// Typed hand-back open questions (MAIN-AGENT-OPERATOR-QUESTION-SCOPE).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OPERATOR_QUESTION_SCOPES, validateCoordinatorHandback } from "../../scripts/loop/_coordinator-handback.mts";
import { runCli } from "../../scripts/loop/validate-coordinator-handback.mts";
import { assert, test } from "../imported-assets-helpers.mjs";
import { exitCodeOf } from "../_helpers.mjs";

const sink = () => ({ text: "", write(chunk) { this.text += String(chunk); return true; } });
const good = { pr: 7, head: "0123456789abcdef0123456789abcdef01234567", nextAction: "await_final_human_approval", workerRunning: false };

test("a packet without openQuestions keeps its result", () => {
  assert.deepEqual(validateCoordinatorHandback(good), { ok: true });
});

test("every listed scope with a non-empty question passes", () => {
  const openQuestions = OPERATOR_QUESTION_SCOPES.map((scope) => ({ question: "Which one?", scope }));
  assert.equal(OPERATOR_QUESTION_SCOPES.length, 8);
  assert.deepEqual(validateCoordinatorHandback({ ...good, openQuestions }), { ok: true });
  assert.deepEqual(validateCoordinatorHandback({ ...good, openQuestions: [] }), { ok: true });
});

test("each refused openQuestions shape refuses with a recovery", () => {
  const shapes = [
    "free text",
    null,
    {},
    ["free text"],
    [null],
    [{ scope: "denial" }],
    [{ question: "", scope: "denial" }],
    [{ question: "  ", scope: "denial" }],
    [{ question: 5, scope: "denial" }],
    [{ question: "Q?" }],
    [{ question: "Q?", scope: "file_a_followup" }],
    [{ question: "Q?", scope: "denial" }, { question: "Q?", scope: "other" }],
    [{ question: "Q?", scope: ["denial"] }],
    [{ question: "Q?", scope: 5 }],
    [{ question: "Q?", scope: "constructor" }],
  ];
  for (const openQuestions of shapes) {
    const result = validateCoordinatorHandback({ ...good, openQuestions });
    assert.equal(result.refusal, "question_not_operator_scope", JSON.stringify(openQuestions));
    assert.match(result.recovery, /Answer the question from the contracts, apply the answer, name the source/);
    assert.match(result.recovery, /Keep in openQuestions only a question with a listed scope/);
  }
});

test("a pre-PR decision stop with a valid openQuestions passes", () => {
  const packet = { status: "report_blocked", nextAction: "report_blocked", workerRunning: false, openQuestions: [{ question: "Accept the ADR?", scope: "adr_acceptance" }] };
  assert.deepEqual(validateCoordinatorHandback(packet), { ok: true });
});

test("an invalid openQuestions on a round-end packet refuses as question_not_operator_scope, not routine_boundary", () => {
  const packet = { ...good, status: "gate_round_end", nextAction: "run_draft_gate", openQuestions: [{ question: "Q?", scope: "nope" }] };
  assert.equal(validateCoordinatorHandback(packet).refusal, "question_not_operator_scope");
});

test("the CLI exits 1 on question_not_operator_scope and the usage names openQuestions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "handback-questions-"));
  try {
    const file = path.join(dir, "packet.json");
    await writeFile(file, JSON.stringify({ ...good, openQuestions: [{ question: "File it?", scope: "nope" }] }));
    const stdout = sink();
    assert.equal(await exitCodeOf(() => runCli(["--packet", file, "--execution", "c1-aaaaaaaa"], { stdout, stderr: sink(), verifyReceipts: async () => ({ ok: true }) })), 1);
    assert.equal(JSON.parse(stdout.text).refusal, "question_not_operator_scope");
    const help = sink();
    await runCli(["--help"], { stdout: help, stderr: sink() });
    assert.match(help.text, /openQuestions/);
    assert.match(help.text, /question_not_operator_scope/);
    for (const scope of OPERATOR_QUESTION_SCOPES) assert.ok(help.text.includes(scope), scope);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
