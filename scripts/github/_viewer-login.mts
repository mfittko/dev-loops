import "@dev-loops/core/config/gh-settings"; // request pacing for this read
import { readViewer } from "@dev-loops/core/github/ci-reads";

// Callers pass their command runtime; only `env` reaches the read.
interface GhRuntime { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: unknown }

// The authenticated viewer's own login: the trust boundary every
// gate-authored-provenance decision is anchored to, never rendered marker
// text alone (which a foreign comment could forge just as easily). Shared by
// every caller scoping a marker read/write to its own comments.
export async function resolveAuthenticatedLogin({ env }: GhRuntime): Promise<string> {
  const payload = await readViewer({ env });
  const login = typeof payload?.login === "string" ? payload.login.trim() : "";
  if (login.length === 0) {
    throw new Error("The viewer read returned no login; cannot verify gate-authored marker provenance — fail closed.");
  }
  return login;
}
