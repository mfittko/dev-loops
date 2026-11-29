// Relative, not the @dev-loops/core specifier: this loads when the checkout has no installed dependencies (its import graph needs no package).
import { shellQuote } from "../../packages/core/src/cli/primitives.mjs";

// CLI-CHECKOUT-DELEGATION refusal: the installed CLI exits 1 instead of running stale code when the checkout CLI does not start.
export function checkoutDelegationRefusal({ installed, checkoutVersion, root, code, argv }) {
  return `cli_version_skew: installed ${installed}, checkout ${checkoutVersion}; the checkout CLI did not start (${code}). CLI-CHECKOUT-DELEGATION refused to continue. Rerun: dev-loops-run --repo-root ${shellQuote(root)} cli/index.mjs ${argv.map(shellQuote).join(" ")}`;
}
