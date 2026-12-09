import type { SystemTest } from "./junit.js";

// The verdict of one fault on one deployed system, from three observed runs: the original
// twice, then the fault. Four outcomes, and only these:
//   caught         a test that passed on the original, twice, fails at its own assertion on the fault;
//   ran_but_missed the faulted function ran during the tests and every selected test still passed;
//   not_exercised  the faulted function never ran during the tests;
//   cant_tell      anything else. Never painted as one of the other three.
// The claim is about the named system tests on one pinned revision, never about the system.

export const SYSTEM_OUTCOMES = ["caught", "ran_but_missed", "not_exercised", "cant_tell"] as const;
export type SystemOutcome = (typeof SYSTEM_OUTCOMES)[number];

export const OUTCOME_WORDS: Record<SystemOutcome, string> = {
  caught: "caught",
  ran_but_missed: "ran but missed",
  not_exercised: "not exercised",
  cant_tell: "can't tell"
};

/** What one deploy-and-test run showed. Every field is an observation, not a judgment. */
export interface SystemRunObservation {
  /** The image and file checks passed: the running target is the image that was made, holding the expected file. */
  image_checked: boolean;
  /** Every service was up, and healthy where it has a health check, before the tests. */
  healthy_before_tests: boolean;
  /** The target container neither restarted nor exited while the tests ran. */
  target_stable: boolean;
  /** The test container ended by itself inside its time limit. */
  tests_ended: boolean;
  /** Problems with the test report itself (totals against the list). */
  report_problems: string[];
  tests: SystemTest[];
  /** The module-load marker: the marked file is what the service loaded, and it can write markers. */
  marker_loaded: boolean;
  /** The function-entry marker was already there before the tests started. */
  marker_before_tests: boolean;
  /** The function-entry marker after the tests, read before teardown. */
  marker_ran: boolean;
  /** Anything else that stops this run from counting. */
  problems: string[];
}

export interface SystemVerdict {
  outcome: SystemOutcome;
  /** One plain sentence. */
  statement: string;
  /** Why it is "can't tell", in order found; empty otherwise. */
  reasons: string[];
  /** The tests the claim is about: passed in both original runs. */
  selected_tests: string[];
  /** Tests left out, each with why. */
  left_out: Array<{ id: string; why: string }>;
  /** Tests that caught the fault, at an assertion. */
  caught_by: Array<{ id: string; message: string }>;
  /** Selected tests that failed on the fault, but not at an assertion. */
  failed_elsewhere: Array<{ id: string; message: string }>;
  reach: "ran" | "never_ran" | "unknown";
}

/** Why a run does not count; empty when it is valid. */
export function runProblems(run: SystemRunObservation, which: string): string[] {
  const problems: string[] = [];
  if (!run.image_checked) problems.push(`${which}: the running target could not be shown to be the image that was made.`);
  if (!run.healthy_before_tests) problems.push(`${which}: the system was not healthy before the tests.`);
  if (!run.target_stable) problems.push(`${which}: the target service restarted or exited while the tests ran.`);
  if (!run.tests_ended) problems.push(`${which}: the tests did not end by themselves inside their time limit.`);
  for (const problem of run.report_problems) problems.push(`${which}: ${problem}`);
  for (const problem of run.problems) problems.push(`${which}: ${problem}`);
  return problems;
}

export function classifySystemFault(input: { original_1: SystemRunObservation; original_2: SystemRunObservation; fault: SystemRunObservation; function_name: string }): SystemVerdict {
  const { original_1: a, original_2: b, fault } = input;
  const fn = input.function_name;
  const reasons: string[] = [...runProblems(a, "original run 1"), ...runProblems(b, "original run 2")];
  const byId = (run: SystemRunObservation): Map<string, SystemTest> => new Map(run.tests.map((test) => [test.id, test]));
  const ta = byId(a);
  const tb = byId(b);
  const tf = byId(fault);
  const selected: string[] = [];
  const leftOut: SystemVerdict["left_out"] = [];
  for (const id of [...new Set([...ta.keys(), ...tb.keys()])].sort()) {
    const x = ta.get(id);
    const y = tb.get(id);
    // A test whose result differs between the two original runs is unstable: it is left out and named, and the
    // case is judged by the tests that are steady. This is read from the original runs only; nothing the fault
    // run shows makes a test unstable, or brings a left-out test back.
    if (!x || !y) {
      leftOut.push({ id, why: "unstable on the original: reported in one run and not in the other" });
      continue;
    }
    if (x.status !== y.status) {
      leftOut.push({ id, why: `unstable on the original: ${x.status} in one run, ${y.status} in the other` });
      continue;
    }
    if (x.status === "passed") selected.push(id);
    else leftOut.push({ id, why: x.status === "skipped" ? "skipped on the original" : "fails on the original" });
  }
  if (a.marker_ran !== b.marker_ran) reasons.push(`the two original runs disagree on whether ${fn} ran during the tests.`);
  for (const [run, which] of [[a, "original run 1"], [b, "original run 2"], [fault, "the fault run"]] as const) {
    if (run.marker_before_tests) reasons.push(`${which}: ${fn} had already run before the tests started, so the tests cannot be told apart from what else calls it.`);
  }
  // No test at all on the original: nothing ran, and nothing can be said.
  if (reasons.length === 0 && ta.size === 0 && tb.size === 0) reasons.push("the original runs reported no test: there is nothing to judge the fault by.");
  reasons.push(...runProblems(fault, "the fault run"));

  const caughtBy: SystemVerdict["caught_by"] = [];
  const elsewhere: SystemVerdict["failed_elsewhere"] = [];
  for (const id of selected) {
    const test = tf.get(id);
    if (!test) {
      reasons.push(`the fault run did not report ${id}.`);
      continue;
    }
    if (test.status === "skipped") reasons.push(`the fault run skipped ${id}.`);
    if (test.status !== "failed" || !test.failure) continue;
    (test.failure.at_assertion ? caughtBy : elsewhere).push({ id, message: test.failure.message });
  }
  const reach: SystemVerdict["reach"] = fault.marker_ran ? "ran" : fault.marker_loaded ? "never_ran" : "unknown";
  const base = { selected_tests: selected, left_out: leftOut, caught_by: caughtBy, failed_elsewhere: elsewhere, reach };
  const cantTell = (extra: string[] = []): SystemVerdict => {
    const all = [...reasons, ...extra];
    return { outcome: "cant_tell", statement: `Can't tell whether the system tests protect ${fn}: ${all[0] ?? "the runs do not support a claim."}`, reasons: all, ...base, caught_by: [] };
  };
  if (reasons.length > 0) return cantTell();
  // Tests ran on the original and none is steady and passing: nothing is left to judge by. That is "can't tell",
  // and never a catch, whatever the left-out tests did on the fault.
  if (selected.length === 0) return cantTell([`no test that is steady on the original is left to judge ${fn} by (${leftOut.length} left out).`]);

  if (caughtBy.length > 0) {
    // A test that fails at its assertion ran against the fault, whatever the marker says; a marker that says the
    // function never ran contradicts that and is not papered over.
    if (reach === "never_ran") return cantTell([`a test fails at its assertion, yet ${fn} did not run during the tests: the failure cannot be tied to the fault.`]);
    return { outcome: "caught", statement: `Caught: ${caughtBy.length === 1 ? `one system test` : `${caughtBy.length} system tests`} that passed on the original, twice, failed at ${caughtBy.length === 1 ? "its" : "their"} own assertion with the fault in ${fn}.`, reasons: [], ...base };
  }
  if (elsewhere.length > 0) return cantTell(elsewhere.map((test) => `${test.id} failed on the fault, but not at an assertion (${test.message.slice(0, 160)}).`));
  if (reach === "unknown") return cantTell([`every selected test passed, and whether ${fn} ran could not be read (the service did not load the marked file, or could not write its marker).`]);
  if (reach === "ran") {
    if (!a.marker_ran) return cantTell([`${fn} ran during the tests with the fault but not on the original: the runs are not alike.`]);
    return { outcome: "ran_but_missed", statement: `Ran but missed: ${fn} ran during the system tests with the fault in it, and all ${selected.length} selected test(s) still passed.`, reasons: [], ...base };
  }
  if (a.marker_ran) return cantTell([`${fn} ran during the tests on the original but not with the fault: the runs are not alike.`]);
  if (!a.marker_loaded || !b.marker_loaded) return cantTell([`on the original, whether ${fn} ran could not be read.`]);
  return { outcome: "not_exercised", statement: `Not exercised: ${fn} never ran during the ${selected.length} selected system test(s), so they cannot catch a fault in it.`, reasons: [], ...base };
}
