import { buildAdrTripwireField, buildSizeBudgetField } from "@dev-loops/core/loop/pr-gate-coordination";

/**
 * ADR-TRIPWIRE-EARLY-SURFACE: evaluate the ADR tripwire and the size budget
 * for `origin/<baseRefName>...<head>` and return the typed `adrTripwire` and
 * `sizeBudget` fields. Never fetches refs: an unresolvable ref yields an
 * `unknown` outcome.
 */
export async function evaluateEarlySurface({
  baseRefName,
  head,
  prBody = "",
  repoRoot = process.cwd(),
  evaluateAdrTripwireFn,
  evaluatePrSizeBudgetFn,
} = {}) {
  // Without this, settle() would report a missing evaluator as an `unknown` outcome.
  if (typeof evaluateAdrTripwireFn !== "function" || typeof evaluatePrSizeBudgetFn !== "function") {
    throw new TypeError("evaluateEarlySurface requires evaluateAdrTripwireFn and evaluatePrSizeBudgetFn");
  }
  const base = `origin/${baseRefName}`;
  const settle = async (fn) => { try { return await fn(); } catch { return null; } };
  const [adr, size] = await Promise.all([
    settle(() => evaluateAdrTripwireFn({ base, head, prBody, repoRoot })),
    settle(() => evaluatePrSizeBudgetFn({ base, head, repoRoot })),
  ]);
  return { adrTripwire: buildAdrTripwireField(adr), sizeBudget: buildSizeBudgetField(size) };
}
