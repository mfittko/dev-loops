import { buildAdrTripwireField, buildSizeBudgetField } from "@dev-loops/core/loop/pr-gate-coordination";
import { evaluateAdrTripwire } from "./check-adr-tripwire.mjs";
import { evaluatePrSizeBudget } from "./check-size-budget.mjs";
import { pathsMissingFromMatrix } from "../github/waive-adr-tripwire.mjs";

const UNNAMED_CONTRACT_DOCS_REMEDY = "name each unnamedContractDocs path in backticks in a row of the linked issue's AC / DoD matrix, or revert the edit";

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
  issueBody,
  repoRoot = process.cwd(),
  evaluateAdrTripwireFn = evaluateAdrTripwire,
  evaluatePrSizeBudgetFn = evaluatePrSizeBudget,
} = {}) {
  const base = `origin/${baseRefName}`;
  const settle = async (fn) => { try { return await fn(); } catch { return null; } };
  const [adr, size] = await Promise.all([
    settle(() => evaluateAdrTripwireFn({ base, head, prBody, repoRoot })),
    settle(() => evaluatePrSizeBudgetFn({ base, head, repoRoot })),
  ]);
  const adrTripwire = buildAdrTripwireField(adr);
  if (adrTripwire.outcome === "block" && typeof issueBody === "string") {
    const paths = adrTripwire.triggers.filter((t) => t?.type === "contract-doc").map((t) => t.path);
    const { matrixInvalid, missing } = pathsMissingFromMatrix(paths, issueBody);
    if (!matrixInvalid) {
      adrTripwire.unnamedContractDocs = missing;
      if (missing.length > 0) adrTripwire.remedies.push(UNNAMED_CONTRACT_DOCS_REMEDY);
    }
  }
  return { adrTripwire, sizeBudget: buildSizeBudgetField(size) };
}
