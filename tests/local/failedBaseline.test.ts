import { describe, expect, it } from "vitest";
import {
  FAILED_ON_ORIGINAL_NOTE,
  failedOnOriginal,
  MUTANT_TIMEOUT_NOTE,
  NO_RESULT_NOTE,
  NON_ASSERTION_NOTE,
  NON_KILLING_NOTE,
  NOT_EXERCISED_NOTE,
  nonKillingLabelFor,
  nonKillingNoteFor,
  REACH_UNKNOWN_NOTE
} from "../../src/local/proofDoctor.js";
import { byHandCounts } from "../../src/local/viz/byHand.js";

/** SC-03: a test that fails on the original code is never reported as "mutant survived". */
describe("SC-03: a failed baseline", () => {
  it("reads 'fails on the original code', with a note that nothing was measured (D1)", () => {
    expect(failedOnOriginal("unrunnable")).toBe(true);
    expect(nonKillingLabelFor("unrunnable")).toBe("fails on the original code");
    expect(nonKillingNoteFor("unrunnable")).toBe(FAILED_ON_ORIGINAL_NOTE);
    expect(FAILED_ON_ORIGINAL_NOTE).toMatch(/nothing was measured/);
    expect(FAILED_ON_ORIGINAL_NOTE).not.toMatch(/survived/);
  });

  it("an attempt with no status on record is 'no result', never a survivor", () => {
    expect(nonKillingLabelFor(undefined)).toBe("no result");
    expect(nonKillingNoteFor(undefined)).toBe(NO_RESULT_NOTE);
    expect(nonKillingLabelFor("something_new")).toBe("no result");
  });

  it("every other outcome reads as before (D2)", () => {
    expect([nonKillingLabelFor("associated_survived", "ran"), nonKillingNoteFor("associated_survived", "ran")]).toEqual(["mutant survived", NON_KILLING_NOTE]);
    expect([nonKillingLabelFor("not_exercised"), nonKillingNoteFor("not_exercised")]).toEqual(["not exercised", NOT_EXERCISED_NOTE]);
    expect([nonKillingLabelFor("reach_unknown"), nonKillingNoteFor("reach_unknown")]).toEqual(["reach unknown", REACH_UNKNOWN_NOTE]);
    expect([nonKillingLabelFor("associated_survived"), nonKillingNoteFor("associated_survived")]).toEqual(["reach unknown", REACH_UNKNOWN_NOTE]);
    expect([nonKillingLabelFor("mutant_timed_out"), nonKillingNoteFor("mutant_timed_out")]).toEqual(["ran past the time limit", MUTANT_TIMEOUT_NOTE]);
    expect([nonKillingLabelFor("associated_non_assertion_failure"), nonKillingNoteFor("associated_non_assertion_failure")]).toEqual(["mutant failed (non-assertion)", NON_ASSERTION_NOTE]);
  });

  it("a drafted test that fails on the original code is not counted as a written, passing test", () => {
    const run = (mutant_status: string) =>
      byHandCounts({ staticOnly: false, drafts: 0, attempts: [{ target_symbol: "sym:a#f", test_path: "t.test.ts", test_source: "written", classification: "non_killing", mutant_status }] });
    expect(run("unrunnable")).toMatchObject({ written: 0, drafts: 1 });
    expect(run("associated_survived")).toMatchObject({ written: 1, drafts: 0 });
  });
});
