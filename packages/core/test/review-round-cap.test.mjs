import { describe, expect, test } from "bun:test";
import { decideCapRound, describeCapStop, isCapRound, isRoundRefused } from "../src/loop/review-round-cap.mjs";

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

  test("the growth reason names the focus decision and the forecast edit as two exits", () => {
    const text = describeCapStop({ reason: "growth_past_forecast", numbers: { wholeLogicLoc: 721, forecastWloc: 360 } });
    expect(text).toContain("operator focus item whose decision names the act items by fingerprint");
    expect(text).toContain("forecast line under `## Size forecast`");
  });

  test("the round ceiling reason names the focus decision only", () => {
    const text = describeCapStop({ reason: "round_cap_reached", numbers: { round: 7, cap: 4 } });
    expect(text).toContain("round 7 is past the round ceiling of 6");
    expect(text).not.toContain("Size forecast");
    expect(text).toContain("allows one more scoped round once; a round after it is refused again");
    expect(text).toContain("`gates.<draft|preApproval>.maxReviewRounds`");
  });
});
