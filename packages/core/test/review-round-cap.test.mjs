import { describe, expect, test } from "bun:test";
import { ASK_APPROVAL_KEY_RECOVERY } from "../src/github/ask-merge-approval.mjs";
import { FOCUS_FILE_SPENT_TEXT, ROUND_CAP_ONCE_RULE, decideCapRound, describeCapStop, describeGrantExit, isCapRound, isRoundRefused } from "../src/loop/review-round-cap.mjs";

describe("review-round-cap", () => {
  test("cap 0 disables the cap", () => {
    expect(isCapRound(3, 0)).toBe(false);
    expect(isRoundRefused(99, 0)).toBe(false);
  });
});

describe("decideCapRound (GATE-EXEC-CAP-BRAKES)", () => {
  for (const [gate, cap] of [["draft_gate", 4], ["pre_approval_gate", 2]]) {
    const base = { gate, cap, wholeLogicLoc: 100, forecastWloc: 360 };
    test.each([
      ["round 1 is a full round", { round: 1 }, { action: "full_round" }],
      ["a round up to the cap is a full round", { round: cap }, { action: "full_round" }],
      ["round cap+1 is a scoped round", { round: cap + 1 }, { action: "scoped_final_round" }],
      ["round cap+2 is a scoped round", { round: cap + 2 }, { action: "scoped_final_round" }],
      ["a round past cap+2 goes to the operator", { round: cap + 3 }, { action: "operator", reason: "round_cap_reached", numbers: { round: cap + 3, cap } }],
      ["a cap of 0 disables the ceiling", { round: 9, cap: 0 }, { action: "full_round" }],
      ["wholeLogicLoc above twice the forecast stops at any round", { round: 1, wholeLogicLoc: 721 }, { action: "operator", reason: "growth_past_forecast", numbers: { wholeLogicLoc: 721, forecastWloc: 360 } }],
      ["wholeLogicLoc above twice the forecast stops at a scoped round", { round: cap + 1, wholeLogicLoc: 721 }, { action: "operator", reason: "growth_past_forecast", numbers: { wholeLogicLoc: 721, forecastWloc: 360 } }],
      ["wholeLogicLoc at twice the forecast continues", { round: 1, wholeLogicLoc: 720 }, { action: "full_round" }],
      ["an accepted forecast raised to the wholeLogicLoc stops again only above twice that value", { round: 1, wholeLogicLoc: 800, forecastWloc: 800 }, { action: "full_round" }],
      ["no forecast never trips growth", { round: 1, wholeLogicLoc: 9999, forecastWloc: null }, { action: "full_round" }],
      ["a body-only rerun past the ceiling is a full round, not a cap round", { round: cap + 3, bodyOnlyRerun: true }, { action: "full_round" }],
      ["a body-only rerun still stops on growth", { round: cap + 1, bodyOnlyRerun: true, wholeLogicLoc: 721 }, { action: "operator", reason: "growth_past_forecast", numbers: { wholeLogicLoc: 721, forecastWloc: 360 } }],
    ])(`${gate}: %s`, (_name, input, expected) => {
      expect(decideCapRound({ ...base, ...input })).toEqual(expected);
    });
  }

  test("the decision has no fix budget input and no cap_fix_over_budget reason", () => {
    expect(decideCapRound({ round: 4, cap: 3, fixBudget: { logicLoc: 999, addedFiles: 9, maxLines: 1 } })).toEqual({ action: "scoped_final_round" });
    expect(() => describeCapStop({ reason: "cap_fix_over_budget", numbers: {} })).toThrow();
  });

  test("the growth reason names the focus decision, the orchestrator raise and the operator-approved raise", () => {
    const text = describeCapStop({ reason: "growth_past_forecast", numbers: { wholeLogicLoc: 721, forecastWloc: 360 } });
    expect(text).toContain("operator focus item whose decision names the act items by fingerprint");
    expect(text).toContain("the orchestrator raises the forecast line under `## Size forecast`");
    expect(text).toContain("forecast raise rule");
    expect(text).toContain("the operator approves that raise");
    expect(text).toContain("(GATE-EXEC-CAP-BRAKES)");
  });

  test("the round ceiling reason names the focus decision only", () => {
    const text = describeCapStop({ reason: "round_cap_reached", numbers: { round: 7, cap: 4 } });
    expect(text).toContain("round 7 is past the round ceiling of 6");
    expect(text).not.toContain("Size forecast");
    expect(text).toContain("allows one more scoped round once; a round after it is refused again");
    expect(text).toContain("`gates.<draft|preApproval>.maxReviewRounds`");
  });
});

describe("the operator grant exit (GATE-EXEC-CAP-BRAKES)", () => {
  const facts = { gate: "pre_approval_gate", round: 8, repo: "o/r", pr: 12, headSha: "a".repeat(40) };
  const ROUTE = "On Pi or Codex, on a host that holds the approval key, the operator answers that filled question in a Claude Code session with the dev-loops hooks on the same host and account, and the lane then reruns the refused step";

  test("the one-time rule and the spent lead both name the grant question template and its options", () => {
    for (const text of [ROUND_CAP_ONCE_RULE, FOCUS_FILE_SPENT_TEXT]) {
      expect(text).toContain("`Grant <draft_gate|pre_approval_gate> round <r> for <owner/name> PR #<n> at head <40-hex>?`");
      expect(text).toContain("`Yes` (description `Grant this round`) and `No` (description `Do not grant`)");
      expect(text).toContain("`gates.<draft|preApproval>.maxReviewRounds`");
    }
  });

  test("the exit names the Claude Code session route for Pi and Codex next to the filled question and names no grant command", () => {
    for (const headSha of [facts.headSha, null]) {
      const text = describeGrantExit({ ...facts, headSha });
      expect(text).toContain(`at head ${headSha ?? "<40-hex>"}?\``);
      expect(text).toContain(ROUTE);
      expect(text).not.toMatch(/--grant|hook-commit-proposal|decision record/);
    }
  });

  test("the exit fills the question, names the keyless exit, adds the focus file only at cap+3 and names the key recovery for an unusable key", () => {
    const plain = describeGrantExit(facts);
    expect(plain).toContain(`\`Grant pre_approval_gate round 8 for o/r PR #12 at head ${"a".repeat(40)}?\``);
    expect(plain).toContain("Keyless exit: without the hook key (a keyless Pi or Codex host, the CI gate-evidence runner) the operator raises `gates.<draft|preApproval>.maxReviewRounds`");
    expect(plain).not.toContain("operator focus file");
    expect(plain).not.toContain("unusable");
    expect(describeGrantExit({ ...facts, focusFile: true })).toContain(", or passes an operator focus file that decides each open act fingerprint");
    expect(describeGrantExit({ ...facts, headSha: null })).toContain("at head <40-hex>?");
    const keyed = describeGrantExit({ ...facts, keyProblem: "approval key is 3 bytes, not exactly 32" });
    expect(keyed).toContain("The hook key is unusable (approval key is 3 bytes, not exactly 32).");
    expect(keyed).toContain(ASK_APPROVAL_KEY_RECOVERY);
    expect(keyed).toContain("ask the grant question again (not the merge approval question)");
    expect(plain).not.toContain("not the merge approval question");
  });
});
