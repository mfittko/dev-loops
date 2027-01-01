import { deriveInboxSignal, summarizeCurrentPrMode, summarizeCurrentPrStatus } from "./run-state.mts";
import {
  escapeHtml,
  formatStateToken,
} from "./shared.mts";
import type { CopilotLayer, InboxSignal, LoopIterations, ReviewerLayer, ViewerSnapshot, ViewerTarget } from "./shared.mts";

const SNAPSHOT_BADGE_VARIANTS: Record<string, string> = {
  authoritative: "success",
  conflicting: "danger",
  degraded: "warning",
  "checkpoint-only": "warning",
  unavailable: "muted",
};

const INBOX_SIGNAL_BADGE_VARIANTS: Record<InboxSignal, string> = {
  attention: "danger",
  pending: "warning",
  gate: "info",
  ready: "success",
  closed: "muted",
  unknown: "muted",
  waiting: "info",
};

function renderBadge(label: string, variant = "muted") {
  return `<span class="handoff-badge handoff-badge-${escapeHtml(variant)}">${escapeHtml(label)}</span>`;
}

function renderCodeValue(value: unknown, fallback = "not present") {
  return `<code>${escapeHtml(formatStateToken(value, fallback))}</code>`;
}

function renderCard({ kicker, title, body, className = "", dataField = null }: {
  kicker: string;
  title: string;
  body: string;
  className?: string;
  dataField?: string | null;
}) {
  return `<article class="handoff-card viewer-card${className ? ` ${escapeHtml(className)}` : ""}"${dataField ? ` data-field="${escapeHtml(dataField)}"` : ""}>
    ${kicker ? `<p class="handoff-card-kicker">${escapeHtml(kicker)}</p>` : ""}
    ${title ? `<h3>${escapeHtml(title)}</h3>` : ""}
    <div class="viewer-card-body">${body}</div>
  </article>`;
}

function renderCardEmptyState() {
  return '<p class="handoff-empty-copy">not present / unavailable</p>';
}

function renderKeyValueRows(entries: string[][], { compact = false } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return renderCardEmptyState();
  }

  return `<dl class="handoff-kv${compact ? " handoff-kv-compact" : ""}">
    ${entries.map(([label, value]) => `<div class="handoff-kv-row"><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`).join("")}
  </dl>`;
}

function renderStatGrid(stats: { label: string; value: string }[], { columns = "" } = {}) {
  const normalizedStats = Array.isArray(stats) ? stats.filter(Boolean) : [];
  if (normalizedStats.length === 0) {
    return renderCardEmptyState();
  }

  return `<div class="handoff-stat-grid viewer-stat-grid${columns ? ` ${escapeHtml(columns)}` : ""}">
    ${normalizedStats.map(({ label, value }) => `<div class="handoff-stat"><span class="handoff-stat-label">${escapeHtml(label)}</span><span class="handoff-stat-value">${value}</span></div>`).join("")}
  </div>`;
}

function renderCardList(items: unknown[] | undefined, { emptyText = "none" } = {}) {
  if (!Array.isArray(items)) {
    return `<p class="handoff-empty-copy">not present / unavailable</p>`;
  }
  if (items.length === 0) {
    return `<p class="handoff-empty-copy">${escapeHtml(emptyText)}</p>`;
  }

  return `<ul class="viewer-card-list">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
}

function renderCardListBlock(title: string, items: unknown[] | undefined) {
  return `<div class="viewer-card-list-block">
    <h4>${escapeHtml(title)}</h4>
    ${renderCardList(items)}
  </div>`;
}

function renderCurrentStateBadge(stateLabel: string) {
  return renderBadge(stateLabel, SNAPSHOT_BADGE_VARIANTS[stateLabel] ?? "muted");
}

function renderInboxSignalBadge(signal: InboxSignal) {
  return renderBadge(signal.replaceAll("_", " "), INBOX_SIGNAL_BADGE_VARIANTS[signal]);
}

function renderBooleanBadge(value: boolean | undefined, { positive = false } = {}) {
  if (value === true) {
    return renderBadge("true", positive ? "success" : "danger");
  }
  if (value === false) {
    return renderBadge("false", positive ? "muted" : "success");
  }
  return renderBadge("not present", "muted");
}

function buildCopilotLoopIterationEntries(snapshot: ViewerSnapshot | null) {
  const loopIterations = snapshot?.loopIterations;
  if (loopIterations === null || loopIterations === undefined) {
    return null;
  }
  // Deferred is not "unavailable": this block is outside the round-metrics slot
  // the client fills, so rendering the usual `not present` rows here would tell
  // the operator the evidence is missing while the Overview grid shows counts.
  if (loopIterations.available === false && loopIterations.reason === "deferred_by_caller") {
    return [["round metrics", "deferred to the Overview tab, which loads them after first paint"]];
  }

  const humanSummary = loopIterations.available
    ? [
      `state: ${snapshot?.layers?.copilot?.currentState ?? "not present"}`,
      `iterations: ${loopIterations.completedCopilotReviewRounds} completed, ${loopIterations.pendingCopilotReviewRounds} pending`,
      `comments: ${loopIterations.copilotReviewComments} produced, ${loopIterations.unresolvedReviewThreads} unresolved`,
      `fix commits: ${loopIterations.fixCommitsAfterFeedback}`,
    ].join("; ")
    : "not present / unavailable";

  return [
    ["available", escapeHtml(String(loopIterations.available))],
    ["source", escapeHtml(loopIterations.source ?? "not present")],
    ["reason", escapeHtml(loopIterations.reason ?? "not present")],
    ["completedCopilotReviewRounds", escapeHtml(String(loopIterations.completedCopilotReviewRounds ?? "not present"))],
    ["pendingCopilotReviewRounds", escapeHtml(String(loopIterations.pendingCopilotReviewRounds ?? "not present"))],
    ["copilotReviewRequests", escapeHtml(String(loopIterations.copilotReviewRequests ?? "not present"))],
    ["copilotReviewComments", escapeHtml(String(loopIterations.copilotReviewComments ?? "not present"))],
    ["resolvedReviewThreads", escapeHtml(String(loopIterations.resolvedReviewThreads ?? "not present"))],
    ["unresolvedReviewThreads", escapeHtml(String(loopIterations.unresolvedReviewThreads ?? "not present"))],
    ["fixCommitsAfterFeedback", escapeHtml(String(loopIterations.fixCommitsAfterFeedback ?? "not present"))],
    ["humanSummary", escapeHtml(humanSummary)],
  ];
}

// `deferred_by_caller` means the page rendered without the loop-iteration
// fan-out and the client fills this block in from the round-metrics fragment.
export function renderLoopIterationMetrics(loopIterations: LoopIterations | null | undefined) {
  if (loopIterations?.available === false && loopIterations?.reason === "deferred_by_caller") {
    return `<p class="viewer-deferred-metrics" data-round-metrics-status>Loading round metrics…</p>`;
  }
  if (!loopIterations) {
    return renderCardEmptyState();
  }
  return renderStatGrid([
    { label: "completed rounds", value: escapeHtml(String(loopIterations.completedCopilotReviewRounds ?? "not present")) },
    { label: "pending rounds", value: escapeHtml(String(loopIterations.pendingCopilotReviewRounds ?? "not present")) },
    { label: "Copilot comments", value: escapeHtml(String(loopIterations.copilotReviewComments ?? "not present")) },
    { label: "unresolved threads", value: escapeHtml(String(loopIterations.unresolvedReviewThreads ?? "not present")) },
    { label: "resolved threads", value: escapeHtml(String(loopIterations.resolvedReviewThreads ?? "not present")) },
    { label: "fix commits", value: escapeHtml(String(loopIterations.fixCommitsAfterFeedback ?? "not present")) },
  ], { columns: "viewer-stat-grid-3" });
}

export function renderOverviewSection(snapshot: ViewerSnapshot | null) {
  const summary = summarizeCurrentPrStatus(snapshot);
  const loopIterations = snapshot?.loopIterations;

  const stateBody = `${renderStatGrid([
    { label: "status class", value: renderCodeValue(snapshot?.statusClass) },
    { label: "outer state", value: renderCodeValue(snapshot?.outerState) },
    { label: "outerAction", value: renderCodeValue(snapshot?.outerAction) },
    { label: "Copilot state", value: renderCodeValue(snapshot?.layers?.copilot?.currentState) },
    { label: "reviewer state", value: renderCodeValue(snapshot?.layers?.reviewer?.currentState) },
    { label: "reviewer verdict", value: escapeHtml(renderReviewerVerdict(snapshot)) },
    { label: "needs attention", value: renderBooleanBadge(snapshot?.needsAttention) },
    { label: "sourceMode", value: escapeHtml(formatStateToken(snapshot?.sourceMode)) },
  ], { columns: "viewer-stat-grid-2" })}`;

  const metricsBody = `<div class="handoff-next-action viewer-next-action">
    <p><strong>${escapeHtml(summary.label)}.</strong> ${escapeHtml(summary.nextAction)}</p>
  </div>
  <div data-round-metrics-slot>
  ${renderLoopIterationMetrics(loopIterations)}
  </div>
  <div class="viewer-card-list-grid">
    ${renderCardListBlock("markers.missing", snapshot?.markers?.missing)}
    ${renderCardListBlock("markers.stale", snapshot?.markers?.stale)}
    ${renderCardListBlock("markers.conflicts", snapshot?.markers?.conflicts)}
  </div>`;

  return `<section class="viewer-tab-section" aria-label="Overview">
    <div class="viewer-card-grid viewer-card-grid-overview">
      ${renderCard({ kicker: "Overview", title: "Current state", body: stateBody, className: "handoff-card-tight handoff-card-emphasis", dataField: "overview-state" })}
      ${renderCard({ kicker: "Overview", title: "Next action and key metrics", body: metricsBody, className: "handoff-card-tight", dataField: "overview-metrics" })}
    </div>
  </section>`;
}

export function renderOuterLoopSummarySection(snapshot: ViewerSnapshot | null) {
  if (snapshot === null || snapshot === undefined) {
    return renderCard({ kicker: "Layers", title: "Outer-loop", body: renderCardEmptyState(), className: "handoff-card-tight", dataField: "outer-loop-summary" });
  }

  return renderCard({
    kicker: "Layers",
    title: "Outer-loop",
    className: "handoff-card-tight",
    dataField: "outer-loop-summary",
    body: `${renderStatGrid([
      { label: "activeStateFamily", value: escapeHtml(snapshot.activeStateFamily ?? "not present") },
      { label: "outerState", value: renderCodeValue(snapshot.outerState) },
      { label: "outerAction (compatibility)", value: renderCodeValue(snapshot.outerAction) },
      { label: "activeFamilyState", value: escapeHtml(snapshot.activeFamilyState ?? "not present") },
      { label: "statusClass", value: escapeHtml(snapshot.statusClass ?? "not present") },
      { label: "needsAttention", value: renderBooleanBadge(snapshot.needsAttention) },
      { label: "sourceMode", value: escapeHtml(snapshot.sourceMode ?? "not present") },
      { label: "trust", value: escapeHtml(snapshot.trust ?? "not present") },
      { label: "evidence.summary", value: escapeHtml(snapshot.evidence?.summary ?? "not present") },
    ], { columns: "viewer-stat-grid-3" })}
    <div class="viewer-card-list-grid">
      ${renderCardListBlock("evidence.authoritative", snapshot.evidence?.authoritative)}
      ${renderCardListBlock("evidence.checkpoint", snapshot.evidence?.checkpoint)}
    </div>`,
  });
}

export function renderCopilotLayerSection(layer: CopilotLayer | null | undefined, snapshot: ViewerSnapshot | null = null) {
  const loopIterationEntries = buildCopilotLoopIterationEntries(snapshot);

  if (layer === null || layer === undefined) {
    return renderCard({
      kicker: "Layers",
      title: "Copilot",
      className: "handoff-card-tight",
      dataField: "copilot-layer",
      body: `${renderCardEmptyState()}
    <div class="viewer-card-subsection">
      <h4>Copilot loop iterations</h4>
      ${loopIterationEntries ? renderKeyValueRows(loopIterationEntries, { compact: true }) : renderCardEmptyState()}
    </div>`,
    });
  }

  return renderCard({
    kicker: "Layers",
    title: "Copilot",
    className: "handoff-card-tight",
    dataField: "copilot-layer",
    body: `${renderStatGrid([
      { label: "currentState", value: renderCodeValue(layer.currentState) },
      { label: "loopDisposition", value: renderCodeValue(layer.loopDisposition) },
      { label: "sameHeadCleanConverged", value: renderBooleanBadge(layer.sameHeadCleanConverged, { positive: true }) },
      { label: "terminal", value: renderBooleanBadge(layer.terminal, { positive: true }) },
    ], { columns: "viewer-stat-grid-2" })}
    ${renderCardListBlock("allowedTransitions", layer.allowedTransitions)}
    <div class="viewer-card-subsection">
      <h4>Copilot loop iterations</h4>
      ${loopIterationEntries ? renderKeyValueRows(loopIterationEntries, { compact: true }) : renderCardEmptyState()}
    </div>`,
  });
}


export function renderReviewerLayerSection(layer: ReviewerLayer | null | undefined) {
  if (layer === null || layer === undefined) {
    return renderCard({ kicker: "Layers", title: "Reviewer", body: renderCardEmptyState(), className: "handoff-card-tight", dataField: "reviewer-layer" });
  }

  return renderCard({
    kicker: "Layers",
    title: "Reviewer",
    className: "handoff-card-tight",
    dataField: "reviewer-layer",
    body: `${renderStatGrid([
      { label: "currentState", value: renderCodeValue(layer.currentState) },
      { label: "scope.mode", value: escapeHtml(layer.scope?.mode ?? "not present") },
      { label: "scope.reviewerLogin", value: escapeHtml(layer.scope?.reviewerLogin ?? "not present") },
      { label: "submittedReviewState", value: renderCodeValue(layer.submittedReviewState) },
      { label: "approvedOnCurrentHead", value: renderBooleanBadge(layer.approvedOnCurrentHead, { positive: true }) },
    ], { columns: "viewer-stat-grid-2" })}
    ${renderCardListBlock("allowedTransitions", layer.allowedTransitions)}`,
  });
}

export function renderSteeringSummarySection(layer: { status?: string | null; reason?: string | null } | null | undefined) {
  if (layer === null || layer === undefined) {
    return renderCard({ kicker: "Layers", title: "Steering", body: renderCardEmptyState(), className: "handoff-card-tight", dataField: "steering-summary" });
  }

  return renderCard({
    kicker: "Layers",
    title: "Steering",
    className: "handoff-card-tight",
    dataField: "steering-summary",
    body: renderStatGrid([
      { label: "status", value: escapeHtml(layer.status ?? "not present") },
      { label: "reason", value: escapeHtml(layer.reason ?? "not present") },
    ], { columns: "viewer-stat-grid-2" }),
  });
}

function renderReviewerVerdict(snapshot: ViewerSnapshot | null) {
  if (!snapshot) {
    return "not present";
  }

  if (snapshot.layers?.reviewer?.approvedOnCurrentHead === true) {
    return "approved on current head";
  }

  return formatStateToken(snapshot.layers?.reviewer?.submittedReviewState);
}

function buildPullRequestHref(target: ViewerTarget) {
  if (!target?.repo || target?.pr === null || target?.pr === undefined) {
    return null;
  }
  return `https://github.com/${encodeURIComponent(target.repo).replaceAll("%2F", "/")}/pull/${encodeURIComponent(String(target.pr))}`;
}

export function renderCurrentStateBanner(
  snapshot: ViewerSnapshot | null,
  target: ViewerTarget,
  stateLabel: string,
  selectedTitle: string | null = null,
  // The signal of the list row of this PR, when the list holds it.
  listSignal: string | null = null,
) {
  const summary = summarizeCurrentPrStatus(snapshot);
  const pullRequestHref = buildPullRequestHref(target);
  const mode = summarizeCurrentPrMode(snapshot);
  const heading = typeof selectedTitle === "string" && selectedTitle.trim().length > 0
    ? selectedTitle.trim()
    : `PR #${target.pr}`;
  const targetLabel = target?.repo && target?.pr !== null && target?.pr !== undefined
    ? `${target.repo}#${target.pr}`
    : `PR #${target?.pr ?? "unknown"}`;
  const autoReloadOptions = [
    { value: "off", label: "Off" },
    { value: "60000", label: "1 minute" },
    { value: "300000", label: "5 minutes" },
    { value: "900000", label: "15 minutes" },
  ];

  const metaLine = [
    snapshot?.runId ? `run ${escapeHtml(snapshot.runId)}` : null,
    snapshot?.inspectedAt ? escapeHtml(snapshot.inspectedAt) : null,
    snapshot?.sourceMode ? escapeHtml(`source: ${snapshot.sourceMode}`) : null,
  ].filter(Boolean).join(" · ");

  return `<section class="current-pr-state-banner" aria-label="PR #${escapeHtml(target.pr)}">
    <div class="current-pr-state-heading-row">
      <div class="current-pr-state-heading-copy">
        <p class="current-pr-state-kicker">${pullRequestHref
          ? `<a href="${escapeHtml(pullRequestHref)}">${escapeHtml(targetLabel)}</a>`
          : escapeHtml(targetLabel)}</p>
        <h1>${escapeHtml(heading)}</h1>
      </div>
      ${mode ? `<span class="current-pr-state-mode-indicator" title="${escapeHtml(mode.label)}" aria-label="${escapeHtml(mode.label)}">${escapeHtml(mode.emoji)}</span>` : ""}
    </div>
    <div class="current-pr-state-copy-flow">
      ${metaLine ? `<p class="current-pr-state-meta">${metaLine}</p>` : ""}
      <div class="viewer-badge-row current-pr-state-badge-row">
        ${renderCurrentStateBadge(stateLabel)}
        ${renderInboxSignalBadge(deriveInboxSignal(snapshot, listSignal))}
        ${mode ? renderBadge(mode.label, "info") : ""}
      </div>
      <p class="current-pr-state-summary-headline"><strong>${escapeHtml(summary.label)}</strong></p>
      <p class="current-pr-state-detail">${escapeHtml(summary.summary)}</p>
    </div>
    <div class="current-pr-state-controls" data-auto-reload-controls>
      <label class="current-pr-state-auto-reload-label" for="current-pr-state-auto-reload">
        <span aria-hidden="true">⏱</span>
        <span>Auto-reload:</span>
      </label>
      <select id="current-pr-state-auto-reload" class="current-pr-state-auto-reload-select" data-auto-reload-select aria-label="Auto-reload period">
        ${autoReloadOptions.map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`).join("")}
      </select>
      <button type="button" class="viewer-action-button current-pr-state-reload" data-auto-reload-manual onclick="{ const u = new window.URL(window.location.href); u.searchParams.set('refresh', '1'); window.location.assign(u.toString()); }" title="Reload snapshot (forces a live re-fetch of this PR&#39;s snapshot; the round-metrics and handoff panels keep their own cache windows)" aria-label="Reload snapshot">🔄 Reload</button>
    </div>
  </section>
  <script>
    (() => {
      const AUTO_RELOAD_STORAGE_KEY = "inspect-run-viewer:auto-reload-ms";
      const select = document.querySelector("[data-auto-reload-select]");
      const manualButton = document.querySelector("[data-auto-reload-manual]");
      if (!select || !manualButton) {
        return;
      }

      // Drop the refresh flag from the address bar after the forced load, so
      // auto-reload ticks and plain F5 keep using the cached snapshot.
      try {
        const currentUrl = new URL(window.location.href);
        if (currentUrl.searchParams.has("refresh")) {
          currentUrl.searchParams.delete("refresh");
          window.history.replaceState(null, "", currentUrl.pathname + currentUrl.search + currentUrl.hash);
        }
      } catch {
        // History rewrite is cosmetic; a failure must not break auto-reload wiring.
      }

      let autoReloadTimer = null;
      const clearAutoReloadTimer = () => {
        if (autoReloadTimer !== null) {
          window.clearInterval(autoReloadTimer);
          autoReloadTimer = null;
        }
      };
      const applyAutoReloadValue = (rawValue) => {
        const nextValue = Array.from(select.options).some((option) => option.value === rawValue)
          ? rawValue
          : "off";
        select.value = nextValue;
        const autoReloadEnabled = nextValue !== "off";
        manualButton.hidden = autoReloadEnabled;
        clearAutoReloadTimer();
        if (!autoReloadEnabled) {
          return;
        }
        const intervalMs = Number.parseInt(nextValue, 10);
        if (Number.isFinite(intervalMs) && intervalMs > 0) {
          autoReloadTimer = window.setInterval(() => {
            window.location.reload();
          }, intervalMs);
        }
      };

      let storedValue = "off";
      try {
        storedValue = window.localStorage.getItem(AUTO_RELOAD_STORAGE_KEY) ?? "off";
      } catch {
        storedValue = "off";
      }
      applyAutoReloadValue(storedValue);

      select.addEventListener("change", () => {
        const nextValue = select.value;
        try {
          if (nextValue === "off") {
            window.localStorage.removeItem(AUTO_RELOAD_STORAGE_KEY);
          } else {
            window.localStorage.setItem(AUTO_RELOAD_STORAGE_KEY, nextValue);
          }
        } catch {
          // Ignore localStorage write failures.
        }
        applyAutoReloadValue(nextValue);
      });

      window.addEventListener("beforeunload", clearAutoReloadTimer);
    })();
  </script>`;
}
