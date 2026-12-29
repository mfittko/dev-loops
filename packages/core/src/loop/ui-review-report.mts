/**
 * Report for the ui_review route (Stage 4, terminal reporting stage).
 *
 * Pure decision layer. Maps the Stage-3 ranked findings into:
 *   - a pending draft-review input (consumed by buildDraftReviewPayload — the
 *     shared poster's contract: {path,line,body,side:RIGHT} inline comments, no
 *     `event`), with anchorable findings inlined on their exact diff anchors and
 *     non-anchorable findings retained in the review body,
 *   - a severity->event policy (a confirmed user-facing server error maps to
 *     REQUEST_CHANGES ONLY when the caller authorizes submit; otherwise the
 *     review stays pending with the severity recorded — never auto-submit),
 *   - a self-contained, CSP-safe HTML artifact string (ranked findings + inline
 *     screenshot evidence), and
 *   - a harness-aware hosting directive (Claude Code -> a publishable Artifacts
 *     directive for the orchestrator; any other harness -> a GitHub-native
 *     gist-publish directive the CLI executes, which yields a real per-run URL
 *     or fails closed with a stated reason — never a fake link).
 *
 * All IO (reading the diagnose output + the screenshot bytes, writing the HTML,
 * invoking the poster) lives in the thin CLI. This module reads only its inputs.
 */

import path from "node:path";

import { isClaudeHarness } from "./run-context.mjs";
import { sanitizeCopilotSummonTokens } from "../github/copilot-helpers.mts";
import { trimmedOrNull } from "./normalize.mts";
import { MUST_FIX } from "./ui-review-drive.mts";

/** Findings past this cap are dropped from the artifact and the drop is logged. */
export const ARTIFACT_MAX_FINDINGS = 100;

/** A screenshot whose data URI exceeds this is omitted from the artifact (logged). */
export const ARTIFACT_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

/** The drive kinds that count as a confirmed user-facing server error. Both are
 * must-fix in the drive's classification: an error response the app returned and
 * a server-log exception the request raised. */
const SERVER_ERROR_KINDS = new Set(["error-response", "server-log-exception"]);

interface Anchor {
  path: string;
  line: number;
  side: string;
}

/** The fields that this module reads from a Stage-3 finding. */
interface ReportFinding {
  severity?: string | null;
  kind?: string | null;
  message?: string | null;
  exception?: { type?: string | null; message?: string | null } | null;
  anchor?: Anchor | null;
  anchorable?: boolean;
  nonAnchorableReason?: string | null;
}

interface SnapshotState {
  screenshotPath: string;
  snapshotSkipReason?: string;
}

interface ImageState {
  flow?: string | null;
  step?: string | null;
  path?: string;
  dataUri?: string;
}

interface Hosting {
  hosting?: string;
  reason?: string;
  gist?: { rawUrl?: string | null } | null;
}

/** A confirmed user-facing server error: a must-fix error-response / server-log
 * exception. This is the single-source predicate the severity policy keys off. */
function isBlockingFinding(finding: ReportFinding) {
  // `has` is false for a missing kind.
  return finding?.severity === MUST_FIX && SERVER_ERROR_KINDS.has(finding?.kind as string);
}

/** Render a finding's reproduced exception as one line, falling back to its
 * message when the drive captured no parseable exception. */
function reproducedLine(finding: ReportFinding) {
  const type = finding?.exception?.type;
  const message = finding?.exception?.message;
  if (typeof type === "string" && type.length > 0) {
    return message ? `${type}: ${message}` : type;
  }
  return typeof finding?.message === "string" && finding.message.length > 0
    ? finding.message
    : "Captured failure (no exception detail)";
}

/** A short, kind-specific fix direction. Deliberately generic — the goal is to
 * point the author at the changed line, not to prescribe the patch. */
function fixDirection(kind: unknown) {
  switch (kind) {
    case "error-response":
      return "Fix the request path so it no longer returns an error response.";
    case "server-log-exception":
    case "page-error":
      return "Guard the throwing code path; the exception above was raised here.";
    case "request-failed":
      return "The request from this change failed at the wire; verify the endpoint/URL.";
    default:
      return "Address the reproduced failure on this changed line.";
  }
}

/** Inline-comment body for an anchorable finding: reproduced exception + fix direction. */
export function formatInlineBody(finding: ReportFinding): string {
  return `Reproduced in the running app: ${reproducedLine(finding)}\nFix direction: ${fixDirection(finding?.kind)}`;
}

/**
 * Severity->event policy (pure). A confirmed user-facing server error maps to
 * REQUEST_CHANGES ONLY when submit is authorized; otherwise the review stays
 * pending (event null) with the severity recorded. Never auto-submits.
 *
 * @param {{findings?: object[], submitAuthorized?: boolean}} [input]
 * @returns {{event: "REQUEST_CHANGES"|null, blocking: boolean, submitAuthorized: boolean, severity: string}}
 */
export function severityToEvent({ findings = [], submitAuthorized = false }: { findings?: ReportFinding[]; submitAuthorized?: boolean } = {}) {
  const list = Array.isArray(findings) ? findings : [];
  const blocking = list.some(isBlockingFinding);
  const severity = blocking
    ? MUST_FIX
    : (list.some((f) => f?.severity === MUST_FIX) ? MUST_FIX : (list.length > 0 ? "note" : "none"));
  return {
    event: submitAuthorized && blocking ? "REQUEST_CHANGES" : null,
    blocking,
    submitAuthorized: Boolean(submitAuthorized),
    severity,
  };
}

/**
 * Harness-aware hosting directive (pure). Claude Code -> a publishable Artifacts
 * directive for the orchestrator to host (this module never calls an agent tool
 * itself). Any other harness -> the portable GitHub-native default: publish the
 * self-contained HTML as a secret GitHub Gist (a real per-run URL, zero repo
 * pollution). This module decides the STRATEGY only; the CLI performs the gist
 * publish IO and fails closed with a stated reason if it does not yield a URL.
 * The self-contained HTML is produced regardless; only this link step differs.
 *
 * @param {{htmlPath: string, env?: Record<string,string|undefined>}} input
 */
export function decideHosting({ htmlPath, env = process.env }: { htmlPath?: string | null; env?: Record<string, string | undefined> } = {}) {
  if (isClaudeHarness(env)) {
    return { hosting: "claude-artifact", publishable: true, htmlPath: htmlPath ?? null };
  }
  return { hosting: "github-gist", publishable: true, htmlPath: htmlPath ?? null };
}

/** One review-body line describing where the screenshot artifact lives. Links a
 * real hosted URL when one exists; otherwise states the harness-aware status so
 * the review never blocks on hosting. */
function artifactBodyLine({ hosting, hostedUrl }: { hosting: Hosting | null; hostedUrl: unknown }) {
  if (typeof hostedUrl === "string" && hostedUrl.length > 0) {
    // Only an ACTUALLY-published gist gets the source-rendered caveat: an explicit
    // --hosted-url override leaves the strategy as github-gist but sets no gist, so
    // a self-hosted (maybe live-rendered) URL falls through to the neutral line.
    const rawUrl = hosting?.gist?.rawUrl;
    if (rawUrl) {
      // A gist renders HTML as source, not a live page; the raw file is the
      // download/plain-text view — surface it so "open raw" is actually actionable.
      return `Screenshot artifact (GitHub Gist — renders as source; open the raw file to view/download the HTML): ${hostedUrl} (raw: ${rawUrl})`;
    }
    return `Screenshot artifact: ${hostedUrl}`;
  }
  if (hosting?.hosting === "claude-artifact") {
    return "Screenshot artifact prepared for Claude Artifacts hosting (published by the harness; see run output).";
  }
  const reason = hosting?.reason ? ` (${hosting.reason})` : "";
  return `Screenshot artifact is unhosted this stage${reason}. Findings are included below.`;
}

/** A finding is inlineable ONLY with a complete anchor buildDraftReviewPayload
 * will keep: a non-blank path and a line > 0 (exactly the payload's inline
 * filter), side RIGHT. A finding flagged anchorable but carrying a
 * malformed/incomplete anchor (blank path, line <= 0) falls back to the body
 * (summaryFindings) instead of being dropped by the payload's inline filter. */
function hasValidAnchor(finding: ReportFinding): finding is ReportFinding & { anchor: Anchor } {
  const a = finding?.anchor;
  return Boolean(
    finding?.anchorable &&
    a &&
    typeof a.path === "string" && a.path.trim().length > 0 &&
    typeof a.line === "number" && a.line > 0 &&
    a.side === "RIGHT"
  );
}

/** Body line for a non-anchorable finding: it is kept, never dropped. */
function nonAnchorableBodyMessage(finding: ReportFinding) {
  const reason = finding?.nonAnchorableReason ? ` — not inlined: ${finding.nonAnchorableReason}` : "";
  return `${reproducedLine(finding)}${reason}`;
}

function missingSnapshotLine(unsnapped: SnapshotState[], total: number) {
  const names = unsnapped.map((s) => path.basename(path.dirname(s.screenshotPath)));
  const reasons = [...new Set(unsnapped.map((s) => s.snapshotSkipReason))];
  return `No accessibility snapshot for ${unsnapped.length} of ${total} states: ${names.join(", ")}. Reason: ${reasons.join("; ")}`;
}

/**
 * Map Stage-3 findings + hosting status into the merged-result input that the
 * shared buildDraftReviewPayload consumes. Anchorable findings become inline
 * comments on their exact {path,line,side:RIGHT} anchors; the artifact line and
 * every non-anchorable finding are retained as summary (body) findings.
 *
 * @param {{findings?: object[], headSha?: string|null, hosting?: object, hostedUrl?: string, driveIncomplete?: string|null, states?: {screenshotPath:string,snapshotSkipReason?:string}[]}} input
 */
export function buildReviewInput({ findings = [], headSha = null, hosting = null, hostedUrl = null, driveIncomplete = null, states = [] }: {
  findings?: ReportFinding[];
  headSha?: string | null;
  hosting?: Hosting | null;
  hostedUrl?: string | null;
  driveIncomplete?: string | null;
  states?: SnapshotState[];
} = {}) {
  const unsnapped = states.filter((s) => s?.snapshotSkipReason);
  const list = Array.isArray(findings) ? findings : [];
  const anchorable = list.filter(hasValidAnchor);
  const nonAnchorable = list.filter((f) => !hasValidAnchor(f));

  // Untrusted target-app text (exception type/message, log lines, nonAnchorableReason)
  // flows into these bodies. Sanitize copilot-summon tokens before they enter the
  // payload buildDraftReviewPayload posts verbatim — every sibling posting path does.
  const inlineComments = anchorable.map((f) => ({
    path: f.anchor.path,
    line: f.anchor.line,
    message: sanitizeCopilotSummonTokens(formatInlineBody(f)),
    severity: f.severity ?? "note",
  }));

  const summaryFindings = [
    ...(driveIncomplete
      ? [{ message: sanitizeCopilotSummonTokens(`UI drive incomplete: ${driveIncomplete}. This review is not a clean result.`), severity: "note" }]
      : []),
    { message: sanitizeCopilotSummonTokens(artifactBodyLine({ hosting, hostedUrl })), severity: "note" },
    ...(unsnapped.length > 0
      ? [{ message: sanitizeCopilotSummonTokens(missingSnapshotLine(unsnapped, states.length)), severity: "note" }]
      : []),
    ...nonAnchorable.map((f) => ({ message: sanitizeCopilotSummonTokens(nonAnchorableBodyMessage(f)), severity: f.severity ?? "note" })),
  ];

  const blocking = list.some(isBlockingFinding);
  const verdict = blocking ? "REQUEST_CHANGES" : (list.length === 0 && !driveIncomplete ? "APPROVE" : "COMMENT");

  return {
    headSha: trimmedOrNull(headSha),
    verdict,
    inlineComments,
    summaryFindings,
    totalFindings: list.length,
    runsMerged: 0,
  };
}

function escapeHtml(value: unknown) {
  return String(value).replace(/[&<>"']/gu, (c) => (
    // The pattern matches only these five keys.
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[c]
  ));
}

const ARTIFACT_STYLE = [
  "body{font:14px/1.5 system-ui,sans-serif;margin:0;padding:24px;color:#1a1a1a;background:#fafafa}",
  "h1{font-size:20px;margin:0 0 4px}",
  ".meta{color:#666;margin-bottom:20px}",
  ".finding{border:1px solid #ddd;border-radius:6px;padding:12px 16px;margin:0 0 12px;background:#fff}",
  ".finding.blocking{border-left:4px solid #c0392b}",
  ".finding.note{border-left:4px solid #999}",
  ".sev{font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:.05em}",
  ".anchor{color:#2c3e50;font-family:ui-monospace,monospace;font-size:12px}",
  ".exc{font-family:ui-monospace,monospace;white-space:pre-wrap;margin:6px 0}",
  ".reason{color:#c0392b;font-size:12px}",
  "img{max-width:100%;border:1px solid #ddd;border-radius:4px;margin-top:12px}",
].join("");

const ARTIFACT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

/**
 * Build the self-contained, CSP-safe HTML artifact (ranked findings + inline
 * screenshot evidence). Fully inlined: no external scripts/styles/fonts/images.
 * Bounded caps (findings past ARTIFACT_MAX_FINDINGS, an oversized screenshot)
 * are applied here and returned in `caps` so the CLI can log them — never a
 * silent truncation.
 *
 * @param {{findings?: object[], counts?: object, pr?: object, screenshot?: {path:string,dataUri:string}|null, states?: {flow:string|null,step:string|null,path:string,dataUri:string}[], generatedAt?: string}} input
 * @returns {{html: string, caps: string[]}}
 */
export function buildArtifactHtml({ findings = [], counts = {}, pr = {}, screenshot = null, states = [], generatedAt }: {
  findings?: ReportFinding[];
  counts?: { total?: number; anchorable?: number };
  pr?: { number?: number; headSha?: string | null };
  screenshot?: { dataUri?: string; path?: string } | null;
  states?: ImageState[];
  generatedAt?: string;
} = {}): { html: string; caps: string[] } {
  const caps: string[] = [];
  const list = Array.isArray(findings) ? findings : [];

  let shown = list;
  if (list.length > ARTIFACT_MAX_FINDINGS) {
    shown = list.slice(0, ARTIFACT_MAX_FINDINGS);
    caps.push(`artifact: findings truncated to ${ARTIFACT_MAX_FINDINGS} of ${list.length} (${list.length - ARTIFACT_MAX_FINDINGS} not rendered)`);
  }

  let screenshotHtml = "";
  if (screenshot && typeof screenshot.dataUri === "string") {
    if (screenshot.dataUri.length > ARTIFACT_MAX_SCREENSHOT_BYTES) {
      caps.push(`artifact: screenshot omitted (${screenshot.dataUri.length} bytes > ${ARTIFACT_MAX_SCREENSHOT_BYTES} cap): ${screenshot.path ?? "unknown"}`);
    } else {
      screenshotHtml = `<h2>Reproduced evidence</h2><img alt="reproduced state" src="${escapeHtml(screenshot.dataUri)}" />`;
    }
  }

  // One labeled image per named state, shown whether or not the state has a finding.
  const stateImgs: string[] = [];
  for (const s of Array.isArray(states) ? states : []) {
    if (typeof s?.dataUri !== "string") continue;
    if (screenshot && s.path === screenshot.path) continue; // already shown as reproduced evidence
    if (s.dataUri.length > ARTIFACT_MAX_SCREENSHOT_BYTES) {
      caps.push(`artifact: state screenshot omitted (${s.dataUri.length} bytes > ${ARTIFACT_MAX_SCREENSHOT_BYTES} cap): ${s.path ?? "unknown"}`);
      continue;
    }
    const label = [s.flow, s.step].filter((p) => p !== null && p !== undefined).join(" / ") || "state";
    stateImgs.push(`<figure><figcaption>${escapeHtml(label)}</figcaption><img alt="${escapeHtml(label)}" src="${escapeHtml(s.dataUri)}" /></figure>`);
  }
  const statesHtml = stateImgs.length > 0 ? `<h2>Named states</h2>${stateImgs.join("")}` : "";

  const findingsHtml = shown.map((f) => {
    const blocking = isBlockingFinding(f);
    const cls = blocking ? "blocking" : "note";
    const anchor = f?.anchor
      ? `<div class="anchor">${escapeHtml(f.anchor.path)}:${escapeHtml(f.anchor.line)} (${escapeHtml(f.anchor.side)})</div>`
      : `<div class="reason">not inlined: ${escapeHtml(f?.nonAnchorableReason ?? "no anchor")}</div>`;
    return [
      `<div class="finding ${cls}">`,
      `<div class="sev">${escapeHtml(f?.severity ?? "note")} · ${escapeHtml(f?.kind ?? "finding")}</div>`,
      `<div class="exc">${escapeHtml(reproducedLine(f))}</div>`,
      anchor,
      "</div>",
    ].join("");
  }).join("");

  const total = Number.isFinite(counts?.total) ? counts.total : list.length;
  const html = [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}" />`,
    "<title>UI review findings</title>",
    `<style>${ARTIFACT_STYLE}</style>`,
    "</head><body>",
    `<h1>UI review findings — PR #${escapeHtml(pr?.number ?? "?")}</h1>`,
    `<div class="meta">head ${escapeHtml(pr?.headSha ?? "?")} · ${escapeHtml(total)} finding(s) · ${escapeHtml(counts?.anchorable ?? 0)} anchorable · generated ${escapeHtml(generatedAt ?? "")}</div>`,
    findingsHtml,
    screenshotHtml,
    statesHtml,
    "</body></html>",
  ].join("");

  return { html, caps };
}
