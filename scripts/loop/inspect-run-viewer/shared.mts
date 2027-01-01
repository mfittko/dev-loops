import { tryNormalizeRepoSlug } from "@dev-loops/core/github/repo-slug";

export type InboxSignal = "attention" | "pending" | "gate" | "ready" | "closed" | "unknown" | "waiting";

export interface ViewerTarget {
  repo: string;
  pr: number;
}

export interface LoopIterations {
  available?: boolean;
  source?: string | null;
  reason?: string | null;
  completedCopilotReviewRounds?: number | null;
  pendingCopilotReviewRounds?: number | null;
  copilotReviewRequests?: number | null;
  copilotReviewComments?: number | null;
  resolvedReviewThreads?: number | null;
  unresolvedReviewThreads?: number | null;
  fixCommitsAfterFeedback?: number | null;
}

export interface CopilotLayer {
  currentState?: string;
  loopDisposition?: string | null;
  sameHeadCleanConverged?: boolean;
  terminal?: boolean;
  allowedTransitions?: string[];
}

export interface ReviewerLayer {
  currentState?: string;
  scope?: { mode?: string | null; reviewerLogin?: string | null };
  submittedReviewState?: string | null;
  approvedOnCurrentHead?: boolean;
  allowedTransitions?: string[];
}

// The parts of an inspect-run snapshot that the viewer reads. Every field is
// optional: the viewer renders what a partial snapshot holds.
export interface ViewerSnapshot {
  target?: ViewerTarget;
  runId?: string;
  inspectedAt?: string;
  activeStateFamily?: string;
  activeFamilyState?: string;
  outerState?: string;
  outerAction?: string;
  allowedTransitions?: string[];
  statusClass?: string;
  needsAttention?: boolean;
  sourceMode?: string;
  trust?: string;
  lifecyclePhase?: string | null;
  lifecycleAllowedTransitions?: string[] | null;
  evidence?: { summary?: string; authoritative?: string[]; checkpoint?: string[] };
  markers?: { missing?: string[]; stale?: string[]; conflicts?: string[] };
  loopIterations?: LoopIterations | null;
  layers?: {
    copilot?: CopilotLayer | null;
    reviewer?: ReviewerLayer | null;
    steering?: { status?: string | null; reason?: string | null } | null;
  };
}

export function escapeHtml(value: unknown) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderSnapshotStateLabel(snapshot: ViewerSnapshot | null | undefined) {
  if (!snapshot) {
    return "unavailable";
  }
  if (snapshot.sourceMode === "unavailable") {
    return "unavailable";
  }
  if (Array.isArray(snapshot.markers?.conflicts) && snapshot.markers.conflicts.length > 0) {
    return "conflicting";
  }
  if (snapshot.sourceMode === "checkpoint-only") {
    return "checkpoint-only";
  }
  if (snapshot.sourceMode === "partial") {
    return "degraded";
  }
  return "authoritative";
}

export function formatStateToken(value: unknown, fallback = "not present") {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fallback;
  }
  return value.trim();
}

export function humanizeStateToken(value: unknown) {
  const token = formatStateToken(value, "not present");
  if (token === "not present") {
    return token;
  }
  return token.replaceAll("_", " ");
}

export function titleCaseWords(value: string) {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function renderTargetKey(target: { repo?: unknown; pr?: unknown } | null | undefined) {
  if (!target || target.pr === null || target.pr === undefined) {
    return "";
  }
  const normalizedRepo = tryNormalizeRepoSlug(target.repo as string);
  if (normalizedRepo === null) {
    return "";
  }
  return `${normalizedRepo}#${target.pr}`;
}

const VALID_INBOX_SIGNALS: ReadonlySet<string> = new Set<InboxSignal>(["attention", "pending", "gate", "ready", "closed", "unknown", "waiting"]);

export function normalizeInboxSignal(signal: unknown, fallback: InboxSignal = "unknown"): InboxSignal {
  const normalized = typeof signal === "string" ? signal.trim().toLowerCase() : "";
  return VALID_INBOX_SIGNALS.has(normalized) ? normalized as InboxSignal : fallback;
}
