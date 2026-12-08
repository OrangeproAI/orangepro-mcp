import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — .mjs spike reporter, no type declarations
import DynamicProofReporter from "../../scripts/spikes/dynamic-proof-vitest-reporter.mjs";

/**
 * Regression for the Vitest hook-compatibility fix: newer Vitest (v4+) emits
 * `onTestRunEnd(modules)` (module objects wrapped in `.task`) instead of the
 * older `onFinished(files)`. The reporter must produce the SAME assertion report
 * from both hooks — otherwise proofs silently fail to close on v4 repos (Medplum),
 * which under-confirms Proven. This test drives both hooks with mock task trees
 * and asserts byte-identical output, and that a failing assertion reads `failed`
 * while a passing test reads `passed` (the proof gate the oracle reads).
 */
describe("dynamic-proof vitest reporter — onFinished/onTestRunEnd compatibility", () => {
  const testFile = "/repo/src/order.service.test.ts";
  // One suite with a genuinely-failing assertion and a passing test.
  const suite = () => ({
    name: "OrderService",
    tasks: [
      {
        name: "total is 4",
        result: {
          state: "fail",
          errors: [
            {
              name: "AssertionError",
              message: "expected null to be 4",
              stack: "AssertionError: expected null to be 4\n    at order.service.test.ts:3:1",
              actual: null,
              expected: 4,
              operator: "strictEqual"
            }
          ]
        }
      },
      { name: "is a class", result: { state: "pass", errors: [] } }
    ]
  });

  const runHook = (hook: "onFinished" | "onTestRunEnd"): { name: string; assertionResults: any[] } => {
    const dir = mkdtempSync(join(tmpdir(), "opro-reporter-"));
    const out = join(dir, "report.json");
    const prev = process.env.OPRO_DYNAMIC_PROOF_REPORT;
    process.env.OPRO_DYNAMIC_PROOF_REPORT = out;
    try {
      const reporter = new DynamicProofReporter();
      if (hook === "onFinished") {
        // older Vitest: a "file" IS the task, carrying filepath + tasks
        reporter.onFinished([{ filepath: testFile, tasks: [suite()] }]);
      } else {
        // newer Vitest (v4): a "module" wraps the task under `.task`
        reporter.onTestRunEnd([{ task: { file: { filepath: testFile }, tasks: [suite()] } }]);
      }
      return JSON.parse(readFileSync(out, "utf8")).testResults[0];
    } finally {
      if (prev === undefined) delete process.env.OPRO_DYNAMIC_PROOF_REPORT;
      else process.env.OPRO_DYNAMIC_PROOF_REPORT = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("onTestRunEnd (Vitest v4) resolves the test file name and per-test states", () => {
    const r = runHook("onTestRunEnd");
    expect(r.name).toBe(testFile);
    const byTitle = Object.fromEntries(r.assertionResults.map((a) => [a.title, a.status]));
    expect(byTitle["total is 4"]).toBe("failed");
    expect(byTitle["is a class"]).toBe("passed");
  });

  it("onFinished (older Vitest) produces the same report as onTestRunEnd — the gate is not shifted by hook shape", () => {
    const fromFinished = runHook("onFinished");
    const fromRunEnd = runHook("onTestRunEnd");
    // name + assertion results must be identical across hooks; only the entry point differs.
    expect(fromRunEnd.name).toBe(fromFinished.name);
    expect(fromRunEnd.assertionResults).toEqual(fromFinished.assertionResults);
    // and a failing assertion is genuinely reported failed (the oracle's kill signal)
    expect(fromFinished.assertionResults.some((a) => a.status === "failed")).toBe(true);
    expect(fromFinished.assertionResults.some((a) => a.status === "passed")).toBe(true);
  });
});

/**
 * Serialization edges the proof report must survive without changing the
 * reporter: deeper nested suites with pending leaves, and an assertion error
 * whose `actual` cannot be JSON-encoded and which carries no stack. Each fixture
 * is driven through both hook shapes, and the two reports must agree.
 */
describe("dynamic-proof vitest reporter — serialization edges", () => {
  const testFile = "/repo/src/cart.test.ts";

  const nestedPendingSuite = () => ({
    name: "Cart",
    tasks: [
      {
        name: "checkout",
        tasks: [
          { name: "applies the discount", result: { state: "pass", errors: [] } },
          { name: "is skipped", mode: "skip", result: { state: "skip" } },
          { name: "never ran", mode: "run" }
        ]
      }
    ]
  });

  const circularActualSuite = () => {
    const actual: Record<string, unknown> = { id: 7 };
    actual.self = actual;
    return {
      name: "Cart",
      tasks: [
        {
          name: "totals",
          tasks: [
            {
              name: "matches the snapshot",
              result: {
                state: "fail",
                errors: [
                  {
                    name: "AssertionError",
                    message: "expected cart to deeply equal snapshot",
                    actual,
                    expected: { lines: [{ sku: "A1", qty: 2 }], total: { amount: 40, currency: "USD" } },
                    operator: "deepStrictEqual"
                  },
                  { message: "secondary failure" }
                ]
              }
            }
          ]
        }
      ]
    };
  };

  type Hook = "onFinished" | "onTestRunEnd";

  const runHook = (hook: Hook, suite: () => object): { name: string; assertionResults: any[] } => {
    const dir = mkdtempSync(join(tmpdir(), "opro-reporter-"));
    const out = join(dir, "report.json");
    const prev = process.env.OPRO_DYNAMIC_PROOF_REPORT;
    process.env.OPRO_DYNAMIC_PROOF_REPORT = out;
    try {
      const reporter = new DynamicProofReporter();
      if (hook === "onFinished") {
        reporter.onFinished([{ filepath: testFile, tasks: [suite()] }]);
      } else {
        reporter.onTestRunEnd([{ task: { file: { filepath: testFile }, tasks: [suite()] } }]);
      }
      // parse throws if either hook wrote something that is not JSON
      return JSON.parse(readFileSync(out, "utf8")).testResults[0];
    } finally {
      if (prev === undefined) delete process.env.OPRO_DYNAMIC_PROOF_REPORT;
      else process.env.OPRO_DYNAMIC_PROOF_REPORT = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const bothHooks = (suite: () => object) => {
    const fromFinished = runHook("onFinished", suite);
    const fromRunEnd = runHook("onTestRunEnd", suite);
    expect(fromRunEnd.name).toBe(testFile);
    expect(fromFinished.name).toBe(testFile);
    expect(fromRunEnd.assertionResults).toEqual(fromFinished.assertionResults);
    return fromFinished.assertionResults;
  };

  it("nested suites keep ancestor titles, and skipped or result-less leaves read pending", () => {
    const results = bothHooks(nestedPendingSuite);
    expect(results).toHaveLength(3);
    for (const r of results) expect(r.ancestorTitles).toEqual(["Cart", "checkout"]);
    const byTitle = Object.fromEntries(results.map((r) => [r.title, r]));

    expect(byTitle["applies the discount"].status).toBe("passed");
    expect(byTitle["applies the discount"].fullName).toBe("Cart checkout applies the discount");

    for (const title of ["is skipped", "never ran"]) {
      const leaf = byTitle[title];
      expect(leaf.fullName).toBe(`Cart checkout ${title}`);
      expect(leaf.status).toBe("pending");
      expect(leaf.status).not.toBe("passed");
      expect(leaf.status).not.toBe("failed");
      expect(leaf.failureMessages).toEqual([]);
      expect(leaf.failureDetails).toEqual([]);
    }
  });

  it("a circular actual falls back to a string, expected is preserved, and a missing stack uses name: message", () => {
    const results = bothHooks(circularActualSuite);
    expect(results).toHaveLength(1);
    const [r] = results;
    expect(r.status).toBe("failed");
    expect(r.ancestorTitles).toEqual(["Cart", "totals"]);
    expect(r.fullName).toBe("Cart totals matches the snapshot");

    // no stack: the failure text is built from name and message
    expect(r.failureMessages).toEqual([
      "AssertionError: expected cart to deeply equal snapshot",
      // no name either: the existing "Error" default fills in
      "Error: secondary failure"
    ]);

    const [assertion, bare] = r.failureDetails;
    expect(assertion).toEqual({
      name: "AssertionError",
      constructorName: "Object",
      message: "expected cart to deeply equal snapshot",
      stack: null,
      actual: "[object Object]",
      expected: { lines: [{ sku: "A1", qty: 2 }], total: { amount: 40, currency: "USD" } },
      operator: "deepStrictEqual"
    });
    // absent name and stack stay explicit nulls; absent assertion fields are omitted
    expect(bare).toEqual({
      name: null,
      constructorName: "Object",
      message: "secondary failure",
      stack: null
    });
    for (const key of ["actual", "expected", "operator", "showDiff", "ok", "diff"]) {
      expect(Object.prototype.hasOwnProperty.call(bare, key)).toBe(false);
    }
  });

  it("restores OPRO_DYNAMIC_PROOF_REPORT after each run, whether it was unset or set", () => {
    const original = process.env.OPRO_DYNAMIC_PROOF_REPORT;
    try {
      delete process.env.OPRO_DYNAMIC_PROOF_REPORT;
      runHook("onFinished", circularActualSuite);
      runHook("onTestRunEnd", circularActualSuite);
      expect(process.env.OPRO_DYNAMIC_PROOF_REPORT).toBeUndefined();

      process.env.OPRO_DYNAMIC_PROOF_REPORT = "/previous/report.json";
      runHook("onFinished", nestedPendingSuite);
      runHook("onTestRunEnd", nestedPendingSuite);
      expect(process.env.OPRO_DYNAMIC_PROOF_REPORT).toBe("/previous/report.json");
    } finally {
      if (original === undefined) delete process.env.OPRO_DYNAMIC_PROOF_REPORT;
      else process.env.OPRO_DYNAMIC_PROOF_REPORT = original;
    }
  });
});
