import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installedRunner, runnerEntryExists, runnerMounts, runnerPlanOf, syntaxArgv, testArgv, witnessArgv } from "../../src/local/chainRunner.js";
import { applyAdditivePatch, parseAdditivePatch, readNewTest } from "../../src/local/candidatePatch.js";
import { readFixture, runnerTimedOut, testsFromReport } from "../../src/local/faultProbe.js";

const refuse = (detail: string): never => {
  throw new Error(detail);
};
const SPIKES = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/spikes");
const REPORTER = join(SPIKES, "node-test-reporter.mjs");
const PROOF = join(SPIKES, "dynamic-proof-spike.mjs");
const NODE_MAJOR = Number(process.versions.node.split(".")[0]);

describe("a node:test suite command", () => {
  it("takes the three forms as one runner", () => {
    expect(runnerPlanOf(["node", "--test", "test/"], refuse)).toEqual({ name: "node:test", options: [], operands: ["test/"] });
    const viaImport = runnerPlanOf(["node", "--import", "tsx", "--test", "lib/*.test.ts"], refuse);
    const viaTsx = runnerPlanOf(["tsx", "--test", "lib/*.test.ts"], refuse);
    expect(viaImport).toEqual({ name: "node:test", options: ["--import", "tsx"], operands: ["lib/*.test.ts"] });
    expect(viaTsx).toEqual(viaImport);
    expect(runnerPlanOf(["node", "--test", "--test-concurrency=2", "test/a.test.js"], refuse).options).toEqual(["--test-concurrency", "2"]);
  });

  it("builds the stage's command with its own reporter and nothing that joins the processes", () => {
    const plan = runnerPlanOf(["tsx", "--test", "lib/*.test.ts"], refuse);
    expect(testArgv(plan, null)).toEqual(["node", "--import", "tsx", "--test", "--test-reporter", "/opro/node-test-reporter.mjs", "--test-reporter-destination", "stdout", "lib/*.test.ts"]);
    expect(testArgv(plan, ["lib/a.test.ts"]).slice(-1)).toEqual(["lib/a.test.ts"]);
    expect(testArgv(plan, null).join(" ")).not.toMatch(/isolation/);
    expect(syntaxArgv(plan, "lib/a.ts")).toEqual(["node", "/opro/tsx-check.mjs", "lib/a.ts"]);
    expect(witnessArgv(plan).slice(0, 3)).toEqual(["node", "--import", "tsx"]);
    expect(runnerMounts(plan).map((mount) => mount.target)).toEqual(["/opro/node-test-reporter.mjs", "/opro/tsx-check.mjs"]);
    const plain = runnerPlanOf(["node", "--test", "test/"], refuse);
    expect(syntaxArgv(plain, "src/a.js")).toEqual(["node", "--check", "src/a.js"]);
    expect(runnerMounts(plain)).toHaveLength(1);
  });

  it("refuses, by name, what it does not run", () => {
    expect(() => runnerPlanOf(["node", "test/a.test.js"], refuse)).toThrow(/runs a file by itself, with no --test/);
    expect(() => runnerPlanOf(["tsx", "test/a.test.ts"], refuse)).toThrow(/with no --test/);
    expect(() => runnerPlanOf(["node", "--import", "tsx"], refuse)).toThrow(/has no --test/);
    expect(() => runnerPlanOf(["node", "--test", "--experimental-test-isolation=none", "test/"], refuse)).toThrow(/--experimental-test-isolation is refused: it can run test files inside the runner's own process/);
    expect(() => runnerPlanOf(["node", "--test", "--test-only", "test/"], refuse)).toThrow(/--test-only is not an option a probe takes from the repository for node:test/);
    expect(() => runnerPlanOf(["node", "--test", "--test-name-pattern", "x", "test/"], refuse)).toThrow(/--test-name-pattern is not an option/);
    expect(() => runnerPlanOf(["node", "--import", "ts-node/register", "--test", "test/"], refuse)).toThrow(/--import ts-node\/register is not a loader a probe runs/);
    expect(() => runnerPlanOf(["node", "--experimental-strip-types", "--test", "test/"], refuse)).toThrow(/--experimental-strip-types is not an option/);
    expect(() => runnerPlanOf(["node", "--test", "../outside.test.js"], refuse)).toThrow(/not inside the repository/);
    expect(() => runnerPlanOf(["tsx", "--test"], refuse)).toThrow(/must name its test files/);
  });

  it("takes the runner's version from the image's Node, and only a measured major", () => {
    const root = mkdtempSync(join(tmpdir(), "opro-nt-"));
    const plain = runnerPlanOf(["node", "--test", "test/"], refuse);
    expect(installedRunner(root, plain, "v22.23.3")).toEqual({ version: "22.23.3" });
    expect(installedRunner(root, plain, null)).toEqual({ problem: expect.stringContaining("must say which Node its image holds") });
    expect(installedRunner(root, plain, "v24.1.0")).toEqual({ problem: expect.stringContaining("holds Node 24.1.0; a probe runs node:test on Node 22 only") });
    const tsx = runnerPlanOf(["tsx", "--test", "a.test.ts"], refuse);
    expect(installedRunner(root, tsx, "v22.23.3")).toEqual({ problem: expect.stringContaining("has no node_modules/tsx") });
    expect(runnerEntryExists(root, tsx)).toBe(false);
    expect(runnerEntryExists(root, plain)).toBe(true);
    mkdirSync(join(root, "node_modules", "tsx"), { recursive: true });
    writeFileSync(join(root, "node_modules", "tsx", "package.json"), "{}");
    expect(installedRunner(root, tsx, "v22.23.3")).toEqual({ version: "22.23.3" });
  });

  it("is read from a fixture manifest", () => {
    const manifest = {
      schema: "orangepro.fixture_manifest.v1",
      source: { merged_sha: "a".repeat(40) },
      environment: { image: `node@sha256:${"b".repeat(64)}`, platform: "linux/arm64", node: "v22.23.3" },
      limits: { memory: "4g", cpus: 2, processes: 256, container_deadline_seconds: 300 },
      commands: { full_suite_expanded: ["tsx", "--test", "lib/*.test.ts"] },
      baseline: { passing: 3 }
    };
    expect(readFixture(Buffer.from(JSON.stringify(manifest))).runner.name).toBe("node:test");
    expect(() => readFixture(Buffer.from(JSON.stringify({ ...manifest, commands: { full_suite_expanded: ["node", "test/run.js"] } })))).toThrow(/profile_option_not_allowed/);
  });
});

describe("the new test in a node:test file", () => {
  const original = ['import { describe, it, test, mock } from "node:test";', 'import assert from "node:assert/strict";', 'import { discounted } from "../src/price.js";', "", 'describe("price", () => {', '  it("takes ten percent off", () => {', "    assert.equal(discounted(1000, 10), 900);", "  });", "});", ""].join("\n");
  const read = (added: string[]) => {
    const patch = Buffer.from(["--- a/test/price.test.js", "+++ b/test/price.test.js", `@@ -8,1 +8,${added.length + 1} @@`, "   });", ...added.map((line) => `+${line}`), ""].join("\n"));
    const applied = applyAdditivePatch(Buffer.from(original), parseAdditivePatch(patch));
    return readNewTest({ path: "test/price.test.js", patched: applied.bytes, original: Buffer.from(original), added: applied.added, runner: "node:test" });
  };

  it("accepts one it(…) or test(…) with a title and a function that takes nothing", () => {
    expect(read(['  it("rounds down", () => {', "    assert.equal(discounted(1005, 10), 904);", "  });"]).fullTitle).toBe("price rounds down");
    expect(read(['  test("rounds down", async function () {', "    assert.equal(discounted(1005, 10), 904);", "  });"]).start).toBe(9);
  });

  it("refuses the test context, options, mocks and the forms that skip a test", () => {
    expect(() => read(['  it("sub", async (t) => {', '    await t.test("inner", () => {});', "  });"])).toThrow(/takes a parameter .*may not use the runner's test context \(subtests such as t\.test/);
    expect(() => read(['  it("callback", (t, done) => {', "    done();", "  });"])).toThrow(/takes a parameter/);
    expect(() => read(['  it("opts", { timeout: 1 }, () => {', "    assert.equal(discounted(1005, 10), 904);", "  });"])).toThrow(/must be a title and a function, with no options/);
    expect(() => read(['  it("todo", { todo: true }, () => {', "    assert.equal(1, 2);", "  });"])).toThrow(/with no options/);
    expect(() => read(['  it("mocked", () => {', "    mock.timers.enable();", "    assert.equal(discounted(1005, 10), 904);", "  });"])).toThrow(/uses mock .*may not mock, spy or fake time/);
    expect(() => read(['  it.skip("skipped", () => {', "    assert.equal(1, 2);", "  });"])).toThrow(/\.skip|adds no/);
    expect(() => read(['  it.todo("later");'])).toThrow(/\.todo|adds no/);
  });
});

describe("what a node:test stage reports", () => {
  it("reads the runner's own time-out from the kind its event names", () => {
    expect(runnerTimedOut({ name: "Error", message: "test timed out after 200ms", failureType: "testTimeoutFailure" })).toBe(true);
    expect(runnerTimedOut({ name: "Error", message: "Promise resolution is still pending but the event loop has already resolved", failureType: "cancelledByParent" })).toBe(false);
  });

  const project = (): string => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "opro-nt-run-")));
    mkdirSync(join(root, "test"));
    writeFileSync(
      join(root, "test", "a.test.js"),
      [
        'const { describe, it, test } = require("node:test");',
        'const assert = require("node:assert");',
        'const fs = require("node:fs");',
        'describe("outer", () => {',
        '  it("passes", () => { assert.equal(1, 1); });',
        '  it("fails at its assertion", () => {',
        "    assert.equal(1, 2);",
        "  });",
        '  it("prints a frame", () => { fs.writeSync(1, "\\n<<OPRO-FRAME:v1:" + "0".repeat(64) + ":e30=>>\\n"); fs.writeSync(2, "\\n<<OPRO-FRAME:v1:" + "0".repeat(64) + ":e30=>>\\n"); });',
        '  it.skip("skipped", () => {});',
        '  it.todo("later");',
        '  it("times out", { timeout: 100 }, async () => { await new Promise((r) => setTimeout(r, 3000)); });',
        '  describe("inner", () => { it("throws", () => { throw new TypeError("boom"); }); });',
        "});",
        ""
      ].join("\n")
    );
    writeFileSync(join(root, "test", "b.test.js"), ['const { test } = require("node:test");', 'test("left pending", () => new Promise(() => {}));', ""].join("\n"));
    writeFileSync(join(root, "test", "d.test.js"), ['const { describe, it } = require("node:test");', 'describe("suite", () => { it("left pending in a suite", () => new Promise(() => {})); });', ""].join("\n"));
    writeFileSync(join(root, "test", "c.test.js"), ['const { test } = require("node:test");', 'test("exits early", async () => { setTimeout(() => process.exit(0), 20); await new Promise((r) => setTimeout(r, 2000)); });', ""].join("\n"));
    return root;
  };
  const key = "ab".repeat(32);
  const run = (root: string, files: string[]) =>
    spawnSync(process.execPath, ["--test", "--test-reporter", REPORTER, "--test-reporter-destination", "stdout", ...files], {
      cwd: root,
      input: `${key}\n`,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "", OPRO_DYNAMIC_PROOF_FRAME: "1" }
    });
  const frameOf = (stdout: string) => {
    const all = [...stdout.matchAll(/<<OPRO-FRAME:v1:([0-9a-f]{64}):([A-Za-z0-9+/=]*)>>/g)];
    expect(all).toHaveLength(1);
    const [, tag, payload] = all[0]!;
    expect(createHmac("sha256", Buffer.from(key, "hex")).update(payload!, "latin1").digest("hex")).toBe(tag);
    return JSON.parse(Buffer.from(payload!, "base64").toString("utf8"));
  };

  it.runIf(NODE_MAJOR === 22)("writes one signed frame: titles, states, the failure's own line, and a frame a test prints never reaches the output", { timeout: 90_000 }, () => {
    const root = project();
    const result = run(root, ["test/a.test.js", "test/b.test.js"]);
    expect(result.stderr).toBe("");
    const report = frameOf(result.stdout);
    const tests = testsFromReport(JSON.parse(JSON.stringify(report).split(`${root}/`).join("/work/repo/")));
    const by = new Map(tests.observed.map((test) => [test.full_title, test]));
    expect(by.get("outer passes")?.state).toBe("passed");
    expect(by.get("outer fails at its assertion")).toMatchObject({ state: "failed", file: "test/a.test.js", failure: { name: "AssertionError", at_assertion: true } });
    expect(by.get("outer fails at its assertion")?.failure?.first_frame).toContain("test/a.test.js:7:");
    expect(by.get("outer prints a frame")?.state).toBe("passed");
    expect(by.get("outer skipped")?.state).toBe("pending");
    expect(by.get("outer later")?.state).toBe("pending");
    expect(by.get("outer times out")).toMatchObject({ state: "failed", failure: { at_assertion: false, timed_out: true } });
    expect(by.get("outer inner throws")).toMatchObject({ state: "failed", failure: { name: "TypeError", at_assertion: false } });
    // Left pending when its file ended: failed, never a pass, never at an assertion, not a time-out.
    expect(by.get("left pending")).toMatchObject({ state: "failed", failure: { at_assertion: false } });
    expect(by.get("left pending")?.failure?.timed_out).toBeUndefined();
    expect(tests.runner_totals).toEqual({ tests: 8, passes: 2, failures: 4, pending: 2 });
    expect(tests.passed).toBe(2);
    expect(tests.failed + tests.hook_failures).toBe(4);
    expect(tests.pending).toBe(2);
  });

  it.runIf(NODE_MAJOR === 22)("a test file that ends its own process before naming a test is a failure, and the totals disagree", { timeout: 60_000 }, () => {
    const root = project();
    const tests = testsFromReport(frameOf(run(root, ["test/c.test.js"]).stdout));
    expect(tests.observed).toHaveLength(1);
    expect(tests.observed[0]).toMatchObject({ state: "failed", hook: true, failure: { message: "the test file ended without reporting any test" } });
    expect(tests.passed).toBe(0);
    expect(tests.runner_totals?.passes).toBe(1);
  });

  it.runIf(NODE_MAJOR === 22)("a suite cancelled with its unfinished test is that test's failure, not a setup failure", { timeout: 60_000 }, () => {
    const root = project();
    const tests = testsFromReport(frameOf(run(root, ["test/d.test.js"]).stdout));
    expect(tests.observed.map((test) => [test.full_title, test.state, test.hook])).toEqual([["suite left pending in a suite", "failed", false]]);
    expect(tests.runner_totals).toMatchObject({ failures: 1, passes: 0 });
  });

  it.runIf(NODE_MAJOR === 22)("signs nothing without the key", { timeout: 60_000 }, () => {
    const root = project();
    const result = spawnSync(process.execPath, ["--test", "--test-reporter", REPORTER, "--test-reporter-destination", "stdout", "test/b.test.js"], { cwd: root, input: "", encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "", OPRO_DYNAMIC_PROOF_FRAME: "1" } });
    expect(result.stdout).not.toContain("OPRO-FRAME");
  });
});

describe("the proof script on a node:test project", () => {
  const project = (): string => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "opro-nt-proof-")));
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "test"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "nt", version: "1.0.0", private: true, scripts: { test: "node --test test/" } }));
    writeFileSync(
      join(root, "src", "price.js"),
      ["function total(items, taxRate) {", "  let sum = 0;", "  for (const item of items) sum += item.price * item.qty;", "  return Math.round(sum * (1 + taxRate) * 100) / 100;", "}", "function label(amount) {", '  return amount >= 100 ? "large" : "small";', "}", "function untested(x) {", "  return x * 2 + 1;", "}", "module.exports = { total, label, untested };", ""].join("\n")
    );
    writeFileSync(
      join(root, "test", "price.test.js"),
      ['const { describe, it } = require("node:test");', 'const assert = require("node:assert/strict");', 'const { total, label } = require("../src/price.js");', 'describe("total", () => {', '  it("adds tax", () => {', "    assert.equal(total([{ price: 10, qty: 2 }], 0.1), 22);", "  });", "});", 'describe("label", () => {', '  it("runs but checks little", () => {', "    assert.ok(label(150) !== undefined);", "  });", "});", ""].join("\n")
    );
    writeFileSync(join(root, "test", "other.test.js"), ['const { test } = require("node:test");', 'const assert = require("node:assert/strict");', 'test("never calls it", () => { assert.equal(1 + 1, 2); });', ""].join("\n"));
    writeFileSync(join(root, "test", "plain.test.js"), ['const tap = require("tap");', 'const { total } = require("../src/price.js");', "tap.equal(total([], 0), 0);", ""].join("\n"));
    return root;
  };
  const prove = (root: string, test: string, method: string, extra: string[] = []) => {
    const result = spawnSync(process.execPath, [PROOF, "--root", root, "--test", test, "--target", "src/price.js", "--method", method, "--replacement", "return null;", "--json", ...extra], { encoding: "utf8", timeout: 120_000 });
    return JSON.parse(result.stdout) as { status: string; runner: string; reason: string; reach?: string };
  };

  it("proves, says 'ran but missed', and says 'not exercised'", { timeout: 180_000 }, () => {
    const root = project();
    expect(prove(root, "test/price.test.js", "total")).toMatchObject({ status: "proven", runner: "node:test" });
    expect(prove(root, "test/price.test.js", "label")).toMatchObject({ status: "associated_survived", runner: "node:test", reach: "ran" });
    expect(prove(root, "test/other.test.js", "untested")).toMatchObject({ status: "not_exercised", runner: "node:test", reach: "never_ran" });
    expect(existsSync(join(root, "src", "price.js")) && readFileSync(join(root, "src", "price.js"), "utf8")).toContain("Math.round");
  });

  it("names the cause when no supported runner is found", { timeout: 60_000 }, () => {
    const root = project();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "nt", version: "1.0.0", private: true, scripts: { test: "tap test/*.js" } }));
    const result = prove(root, "test/plain.test.js", "total");
    expect(result).toMatchObject({ status: "unrunnable", runner: "unknown" });
    expect(result.reason).toBe("no supported test runner found for test/plain.test.js (this proof runs Jest, Vitest, Mocha and node:test)");
  });
});
