import assert from "node:assert/strict";
import { test } from "bun:test";

import { renderInspectRunViewerHtml } from "../../scripts/loop/inspect-run-viewer/rendering.mts";

const target = { repo: "owner/repo", pr: 55 };
const attention = { needsAttention: true };
const gate = { layers: { copilot: { sameHeadCleanConverged: true } } };
const waiting = { layers: { copilot: { currentState: "waiting_for_copilot_review" } } };
const pending = { layers: { copilot: { currentState: "waiting_for_ci" } } };
const done = { statusClass: "done" };

function signals(listSignal, snapshot) {
  const html = renderInspectRunViewerHtml({ target, snapshot, inboxItems: [{ target, signal: listSignal, snapshot }] });
  const list = /data-inbox-signal="([^"]*)"/.exec(html)[1];
  const detail = /current-pr-state-badge-row">\s*<span[^>]*>[^<]*<\/span>\s*<span[^>]*>([^<]*)<\/span>/.exec(html)[1];
  return [list, detail];
}

// [facts of the list, facts of the snapshot, signal of the list, signal of the detail]
const ROWS = [
  ["attention", null, "attention", "unknown"],
  ["pending", null, "pending", "unknown"],
  ["ready", null, "ready", "unknown"],
  ["waiting", null, "waiting", "unknown"],
  ["closed", null, "closed", "unknown"],
  ["unknown", null, "unknown", "unknown"],
  ["waiting", attention, "waiting", "attention"],
  ["attention", gate, "attention", "gate"],
  ["ready", waiting, "ready", "waiting"],
  ["waiting", pending, "waiting", "pending"],
  ["closed", done, "closed", "ready"],
  ["unknown", done, "ready", "ready"],
  ["attention", attention, "attention", "attention"],
];

test("the list and the detail signal for each row of facts", () => {
  for (const [listSignal, snapshot, list, detail] of ROWS) {
    assert.deepEqual(signals(listSignal, snapshot), [list, detail], `${listSignal} ${JSON.stringify(snapshot)}`);
  }
});
