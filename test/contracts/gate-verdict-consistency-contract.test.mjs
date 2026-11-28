// Contract anchor: GATE-COMMENT-VERDICT-VALUES defines the clean and findings_present
// meanings. The enforcing code is tested where it runs, so this file keeps only the
// rule-ID anchor (STYLE-TEST-ASSERTS-BEHAVIOR):
//   - upsert-checkpoint-verdict refusals: test/github/upsert-checkpoint-verdict.test.mjs
//     and test/github/upsert-checkpoint-verdict-act-list.test.mjs
//   - write-gate-findings-log refusals: test/github/write-gate-findings-log.test.mjs
//   - overallVerdict in --ledger-out: test/loop/consolidate-fanin.test.mjs
//   - merge-time act-list refusals: test/github/detect-checkpoint-evidence-act-list.test.mjs
import { test } from "bun:test";

import { assertRuleOwned } from "./_rule-helpers.mjs";

test("GATE-COMMENT-VERDICT-VALUES is owned by the gate review comment contract", () => {
  assertRuleOwned("GATE-COMMENT-VERDICT-VALUES", "skills/docs/gate-review-comment-contract.md");
  assertRuleOwned("STYLE-TEST-ASSERTS-BEHAVIOR", "skills/docs/contract-style-guide.md");
});
