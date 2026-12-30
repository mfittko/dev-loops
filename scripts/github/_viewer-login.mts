import "@dev-loops/core/config/gh-settings"; // gh throttle pacing for this gh read
import { ghJson } from "@dev-loops/core/github/gh";
import { readViewer } from "@dev-loops/core/github/ci-reads";

type GhRuntime = NonNullable<Parameters<typeof ghJson>[1]>;

// The authenticated `gh` viewer's own login: the trust boundary every
// gate-authored-provenance decision is anchored to, never rendered marker
// text alone (which a foreign comment could forge just as easily). Shared by
// every caller scoping a marker read/write to its own comments.
export async function resolveAuthenticatedLogin({ env, ghCommand, runChild }: GhRuntime): Promise<string> {
  const payload = (!runChild && !ghCommand ? await readViewer({ env }) : await ghJson(["api", "user"], { env, ghCommand, runChild })) as { login?: unknown } | null;
  const login = typeof payload?.login === "string" ? payload.login.trim() : "";
  if (login.length === 0) {
    throw new Error("gh api user returned no login; cannot verify gate-authored marker provenance — fail closed.");
  }
  return login;
}
