/** The grammar of the forecast lines under `## Size forecast` in a spec body (PLAN-SIZE-BAND). */
import { extractSection, stripFencedCode } from "./markdown-sections.mts";

const FORECAST_LINE_RE = /^\s*-\s+forecast:\s+slice=(\S+)\s+wloc=(\d+)(?:\s+files=(\S+))?\s*$/;
const forecastLines = (body: string) => (extractSection(stripFencedCode(body), "Size forecast") ?? "").split(/\r?\n/);
export const forecastPaths = (body: string) => [...new Set(forecastLines(body)
  .flatMap((line) => FORECAST_LINE_RE.exec(line)?.[3]?.split(",") ?? []).filter(Boolean))];

// One grammar claims a forecast attempt: a LIST ITEM (marker `-`, `*`, `+`, `N.`, `N)`) whose first token (ignoring `*`, `_`, backtick) is the word `forecast`, or that contains `wloc=` (spaces around `=` allowed). Non-list lines are never claimed. A claimed line that misses FORECAST_LINE_RE is reported, never dropped.
const FORECAST_BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:[*_`]*forecast\b|.*wloc\s*=)/iu;

/** The wloc of every forecast line under `## Size forecast`, in body order (GATE-EXEC-CAP-BRAKES growth limit). */
export const forecastWlocs = (body: string) => forecastLines(body)
  .map((line) => FORECAST_LINE_RE.exec(line)?.[2]).filter(Boolean).map(Number);

/**
 * PLAN-SIZE-BAND forecast lines under `## Size forecast`: one optional line per
 * slice, `- forecast: slice=<id> wloc=<n> [files=<path>,<path>]`. The forecast is
 * a review-load signal; a missing line or a large wloc is never a finding. A
 * forecast bullet that fails to parse is one (size_forecast_malformed).
 */
export function lintSizeForecast(body: string) {
  return forecastLines(body)
    .filter((line) => FORECAST_BULLET_RE.test(line) && !FORECAST_LINE_RE.test(line))
    .map((line) => ({ kind: "size_forecast_malformed", id: "size-forecast", detail: { line: line.trim() } }));
}
