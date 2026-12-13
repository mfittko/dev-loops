import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

const main = await readRepo("skills/docs/main-agent-contract.md");
const questions = main.slice(main.indexOf("<!-- rule: MAIN-AGENT-ASK-NOT-BLOCK-LANES -->"), main.indexOf("### Signed owner approval from Codex")).replace(/\s+/g, " ");

test("an async review-cap question with full decision context precedes the next wait and leaves the other lane runnable", () => {
  assert.match(questions, /asynchronous tool.*ask immediately, even when the operator is away.*before the next wait/);
  assert.match(questions, /question names the PR or issue, current head if applicable, last successful step, blocker, preserved work, recommended choice and the effect of each answer/);
  assert.match(questions, /status reply alone does not ask the question/);
  assert.match(questions, /Only the dependent action waits.*authorized refreshes, handoffs, checks and other lanes.*within the lane cap.*without waiting for an operator prompt/s);
});

test("a blocking question is immediate when the operator is active or all running lanes need the decision", () => {
  assert.match(questions, /blocking tool.*ask immediately when the operator is active.*or every running lane needs the answer/);
  assert.match(questions, /Otherwise, record the pending decision in the reply and on the PR or issue.*continue independent lanes.*ask as soon as every running lane needs the answer/);
});

test("answers are consumed once against current facts and only existing authority permits the action", () => {
  assert.match(questions, /While the answer is pending, do not repeat the question on each wait or poll/);
  assert.match(questions, /Consume the answer once when it arrives.*ignore duplicate delivery/);
  assert.match(questions, /Verify that the answer still applies against authoritative state.*a changed head invalidates head-bound approval unless the operation.s existing approval rule preserves it/);
  assert.match(questions, /If current facts require a fresh decision, ask about those facts/);
  assert.match(questions, /A valid yes resumes the authorized action.*no follows the declined path.*no answer grants no authority/);
  assert.match(questions, /existing approval and denial rules still apply/);
  assert.match(main, /Native Codex currently lacks that protected approval path/);
  assert.match(main, /Only the answer exactly `Yes` counts/);
});
