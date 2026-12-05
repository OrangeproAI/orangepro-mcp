// The JS/TS proof script fits the repository it runs in: a replacement that compiles under a type check,
// Jest started the way the package starts it, the package's own TypeScript Jest config kept, a failure that
// says why, and a workspace root that names no runner. Each case runs the real script against a stand-in
// Jest that reports what it was given.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const script = path.join(repoRoot, "scripts/spikes/dynamic-proof-spike.mjs");
const reporter = require(path.join(repoRoot, "scripts/spikes/dynamic-proof-jest-reporter.cjs")) as new () => {
  onRunComplete(contexts: unknown, results: unknown): void;
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A stand-in for Jest. It reads `stand-in.json` beside the package.json of the copy it runs in and reports
 * a passing test, a test failing at its assertion, or a file the compiler refused, by what it finds.
 */
const STAND_IN_JEST = String.raw`#!/usr/bin/env node
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const arg = name => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const config = arg("--config");
const rootDir = arg("--rootDir") ?? (config ? path.dirname(config) : process.cwd());
const testAbs = path.resolve(rootDir, arg("--runTestsByPath"));
const plan = JSON.parse(readFileSync(path.join(rootDir, "stand-in.json"), "utf8"));
const stop = text => { process.stderr.write(text + "\n"); process.exit(1); };
if (plan.needsFlag && !process.execArgv.includes(plan.needsFlag) && !String(process.env.NODE_OPTIONS ?? "").includes(plan.needsFlag)) {
  stop("SyntaxError: Cannot use import statement outside a module");
}
if (plan.refuseConfig && config && new RegExp(plan.refuseConfig).test(config)) stop("stand-in: a generated config replaced the package's own");
if (plan.needsPackages && !existsSync(path.join(rootDir, "node_modules"))) stop("Error: Cannot find module 'left-pad'");
const source = readFileSync(path.join(rootDir, plan.target), "utf8");
const faulty = new RegExp(plan.faultyWhen).test(source);
const lines = readFileSync(testAbs, "utf8").split(/\r?\n/);
const line = Math.max(1, lines.findIndex(text => /\bexpect\s*\(/.test(text)) + 1);
const refused = faulty && plan.refusedBy && new RegExp(plan.refusedBy).test(source) === false;
const suite = refused
  ? { name: testAbs, assertionResults: [], message: plan.target + ":3:3 - error TS2322: Type 'null' is not assignable to type 'void'." }
  : { name: testAbs, assertionResults: [{ ancestorTitles: ["stand-in"], fullName: "stand-in assertion", title: "assertion",
      status: faulty ? "failed" : "passed",
      failureMessages: faulty ? ["Error: expect(received).toBe(expected)\n    at " + testAbs + ":" + line + ":5"] : [], failureDetails: [] }] };
writeFileSync(process.env.OPRO_DYNAMIC_PROOF_REPORT, JSON.stringify({ testResults: [suite] }) + "\n");
if (plan.warns) process.stderr.write("(node:1) ExperimentalWarning: VM Modules is an experimental feature and might change at any time\n");
process.exit(faulty ? 1 : 0);
`;

interface StandIn {
  target: string;
  /** The source reads as faulty when this matches it. */
  faultyWhen: string;
  /** When given, a faulty source the compiler would refuse unless this also matches it. */
  refusedBy?: string;
  needsFlag?: string;
  refuseConfig?: string;
  needsPackages?: boolean;
  warns?: boolean;
}

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "opro-runner-fit-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

function standInBin(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "opro-stand-in-jest-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "jest.cjs");
  writeFileSync(bin, STAND_IN_JEST);
  return bin;
}

interface Output {
  status: string;
  proven: boolean;
  reason: string;
  runner?: string;
  hint?: string;
  packageRoot?: string;
  baseline?: { exitCode: number; failureSummary: string | null };
  mutant?: { exitCode: number; failureSummary: string | null };
}

function prove(root: string, args: string[]): { exit: number | null; stderr: string; out: Output | null } {
  const run = spawnSync(process.execPath, [script, "--root", root, "--jest-bin", standInBin(), "--json", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out: Output | null = null;
  try {
    out = JSON.parse(run.stdout) as Output;
  } catch {
    out = null;
  }
  return { exit: run.status, stderr: run.stderr, out };
}

const TS_SOURCE = ["export class Basket {", "  clear(items: number[]): void {", "    items.length = 0;", "  }", "}", ""].join("\n");
const JS_SOURCE = ["export class Basket {", "  clear(items) {", "    items.length = 0;", "  }", "}", ""].join("\n");
const TEST_FILE = ["import { Basket } from './basket';", "it('clears', () => {", "  expect(new Basket()).toBeDefined();", "});", ""].join("\n");
const JEST_PACKAGE = JSON.stringify({ name: "fit", private: true, devDependencies: { jest: "*" } });
// `// @ts-ignore` directly above the return: the constant then compiles whatever the declared return type.
const IGNORED_RETURN = String.raw`// @ts-ignore\n\s*return null;`;

describe("proof script: a replacement that compiles under a type check", { timeout: 120_000 }, () => {
  const plan = (target: string): StandIn => ({ target, faultyWhen: "return null;", refusedBy: IGNORED_RETURN });
  const args = (target: string): string[] => ["--test", "src/basket.test.ts", "--target", target, "--method", "clear", "--replacement", "return null;", "--runner", "jest"];

  it("writes the constant under // @ts-ignore in a TypeScript file, so a function that returns nothing is still caught at an assertion", () => {
    const repo = makeRepo({ "package.json": JEST_PACKAGE, "src/basket.ts": TS_SOURCE, "src/basket.test.ts": TEST_FILE, "stand-in.json": JSON.stringify(plan("src/basket.ts")) });
    const { out } = prove(repo, args("src/basket.ts"));
    expect(out?.status).toBe("proven");
    expect(out?.proven).toBe(true);
  });

  it("leaves a JavaScript file's replacement as it was: no extra line", () => {
    // The stand-in refuses a faulty source that lacks the ignore line, as a compiler would a typed one.
    const repo = makeRepo({ "package.json": JEST_PACKAGE, "src/basket.js": JS_SOURCE, "src/basket.test.ts": TEST_FILE, "stand-in.json": JSON.stringify(plan("src/basket.js")) });
    const { out } = prove(repo, args("src/basket.js"));
    expect(out?.proven).toBe(false);
    expect(out?.status).toBe("associated_non_assertion_failure");
  });

  it("says so when the fault did not compile, and never calls that a catch", () => {
    const repo = makeRepo({ "package.json": JEST_PACKAGE, "src/basket.js": JS_SOURCE, "src/basket.test.ts": TEST_FILE, "stand-in.json": JSON.stringify(plan("src/basket.js")) });
    const { out } = prove(repo, args("src/basket.js"));
    expect(out?.reason).toBe("the fault did not compile under the repository's type check, so no test ran against it");
    expect(out?.mutant?.failureSummary).toContain("error TS2322");
  });
});

describe("proof script: Jest is started the way the package starts it", { timeout: 120_000 }, () => {
  const FLAG = "--experimental-vm-modules";
  const plan: StandIn = { target: "src/basket.ts", faultyWhen: "return null;", needsFlag: FLAG };
  const files = (scripts: Record<string, string>): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "fit", private: true, devDependencies: { jest: "*" }, scripts }),
    "src/basket.ts": TS_SOURCE,
    "src/basket.test.ts": TEST_FILE,
    "stand-in.json": JSON.stringify(plan)
  });
  const args = ["--test", "src/basket.test.ts", "--target", "src/basket.ts", "--method", "clear", "--replacement", "return null;", "--runner", "jest"];

  it("adds --experimental-vm-modules when the package's own script starts Jest with it", () => {
    for (const test of [`node ${FLAG} $(yarn bin jest)`, `NODE_OPTIONS=${FLAG} jest`, `NODE_OPTIONS="${FLAG}" npx jest --ci`]) {
      const { out } = prove(makeRepo(files({ test })), args);
      expect(out?.baseline?.exitCode, test).toBe(0);
      expect(out?.status, test).toBe("proven");
    }
  });

  it("adds nothing when no script asks for it, or when the flag sits in a script that does not run Jest", () => {
    const without: Array<Record<string, string>> = [{ test: "jest" }, { test: "jest", build: `node ${FLAG} build.mjs` }];
    for (const scripts of without) {
      const { out } = prove(makeRepo(files(scripts)), args);
      expect(out?.baseline?.exitCode).toBe(1);
      expect(out?.status).toBe("unrunnable");
    }
  });

  it("takes the flag from --test-env, and still refuses any other Node option", () => {
    const given = prove(makeRepo(files({ test: "jest" })), [...args, "--test-env", `NODE_OPTIONS=${FLAG}`]);
    expect(given.out?.status).toBe("proven");
    const other = prove(makeRepo(files({ test: "jest" })), [...args, "--test-env", "NODE_OPTIONS=--require=./hook.js"]);
    expect(other.exit).not.toBe(0);
    expect(other.stderr).toContain("NODE_OPTIONS only permits");
  });
});

describe("proof script: the package's own TypeScript Jest config is kept", { timeout: 120_000 }, () => {
  // packages/a imports packages/b through a tsconfig path, so the script has an alias to add to Jest's config.
  const files = (configName: string): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
    "packages/b/package.json": JSON.stringify({ name: "@fit/b", private: true }),
    "packages/b/src/index.ts": "export const rate = 2;\n",
    "packages/a/package.json": JEST_PACKAGE,
    "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@b/*": ["../b/src/*"] } } }),
    [`packages/a/${configName}`]: configName.endsWith(".ts") ? "export default { preset: 'ts-jest' };\n" : "module.exports = { preset: 'ts-jest' };\n",
    "packages/a/src/basket.ts": TS_SOURCE,
    "packages/a/src/basket.test.ts": TEST_FILE,
    "packages/a/stand-in.json": JSON.stringify({ target: "src/basket.ts", faultyWhen: "return null;", refuseConfig: "opro-dynamic-proof-jest" } satisfies StandIn)
  });
  const args = ["--test", "src/basket.test.ts", "--target", "src/basket.ts", "--method", "clear", "--replacement", "return null;", "--runner", "jest"];

  it.each(["jest.config.ts", "jest.config.mts", "jest.config.mjs"])("does not put a generated config in place of %s", (configName) => {
    const repo = makeRepo(files(configName));
    const { out } = prove(path.join(repo, "packages/a"), args);
    expect(out?.baseline?.exitCode).toBe(0);
    expect(out?.status).toBe("proven");
  });
});

describe("proof script: a failed run says why", { timeout: 120_000 }, () => {
  const args = ["--test", "src/basket.test.ts", "--target", "src/basket.ts", "--method", "clear", "--replacement", "return null;", "--runner", "jest"];
  const repoWith = (plan: StandIn): string =>
    makeRepo({ "package.json": JEST_PACKAGE, "src/basket.ts": TS_SOURCE, "src/basket.test.ts": TEST_FILE, "stand-in.json": JSON.stringify(plan) });

  it("a run that passed carries no failure text, whatever it printed", () => {
    const { out } = prove(repoWith({ target: "src/basket.ts", faultyWhen: "return null;", warns: true }), args);
    expect(out?.status).toBe("proven");
    expect(out?.baseline?.failureSummary).toBeNull();
  });

  it("points to --link-node-modules when the copy could not load a package, and not once the flag is given", () => {
    const plan: StandIn = { target: "src/basket.ts", faultyWhen: "return null;", needsPackages: true };
    const without = prove(repoWith(plan), args);
    expect(without.out?.status).toBe("unrunnable");
    expect(without.out?.reason).toBe("baseline test did not pass");
    expect(without.out?.baseline?.failureSummary).toContain("Cannot find module");
    expect(without.out?.hint).toContain("--link-node-modules");
    const repo = repoWith(plan);
    mkdirSync(path.join(repo, "node_modules"));
    const linked = prove(repo, [...args, "--link-node-modules"]);
    expect(linked.out?.status).toBe("proven");
    expect(linked.out?.hint).toBeUndefined();
  });

  it("the Jest reporter keeps the message of a file that could not be loaded, and only then", () => {
    const report = path.join(mkdtempSync(path.join(tmpdir(), "opro-runner-fit-report-")), "report.json");
    tempDirs.push(path.dirname(report));
    const before = process.env.OPRO_DYNAMIC_PROOF_REPORT;
    process.env.OPRO_DYNAMIC_PROOF_REPORT = report;
    try {
      new reporter().onRunComplete(null, {
        testResults: [
          { testFilePath: "/r/a.test.ts", testResults: [], failureMessage: "\u001b[1m  ● Test suite failed to run\u001b[22m\n\n    src/a.ts:1:1 - error TS2322: no.\n" },
          { testFilePath: "/r/b.test.ts", testResults: [{ title: "t", fullName: "t", status: "failed", failureMessages: ["Error: x"] }], failureMessage: "● t\n\n    Error: x" }
        ]
      });
    } finally {
      if (before === undefined) delete process.env.OPRO_DYNAMIC_PROOF_REPORT;
      else process.env.OPRO_DYNAMIC_PROOF_REPORT = before;
    }
    const written = JSON.parse(require("node:fs").readFileSync(report, "utf8")) as { testResults: Array<{ message?: string; assertionResults: unknown[] }> };
    expect(written.testResults[0].message).toBe("src/a.ts:1:1 - error TS2322: no.\n");
    expect(written.testResults[1].message).toBeUndefined();
    expect(written.testResults[1].assertionResults).toHaveLength(1);
  });
});

describe("proof script: a workspace root that names no test runner", { timeout: 120_000 }, () => {
  const files = (): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
    "packages/a/package.json": JEST_PACKAGE,
    "packages/a/src/basket.ts": TS_SOURCE,
    "packages/a/src/basket.test.ts": TEST_FILE,
    "packages/a/stand-in.json": JSON.stringify({ target: "src/basket.ts", faultyWhen: "return null;" } satisfies StandIn),
    "packages/plain/package.json": JSON.stringify({ name: "@fit/plain", private: true }),
    "packages/plain/src/other.ts": "export class Other {\n  clear(items: number[]): void {\n    items.length = 0;\n  }\n}\n"
  });

  it("runs from the package that holds the test and the target and names a runner, and says which", () => {
    const repo = makeRepo(files());
    const { out } = prove(repo, ["--test", "packages/a/src/basket.test.ts", "--target", "packages/a/src/basket.ts", "--method", "clear", "--replacement", "return null;"]);
    expect(out?.runner).toBe("jest");
    expect(out?.status).toBe("proven");
    expect(out?.packageRoot).toBe("packages/a");
  });

  it("gives the same verdict as a run started inside that package", () => {
    const repo = makeRepo(files());
    const inside = prove(path.join(repo, "packages/a"), ["--test", "src/basket.test.ts", "--target", "src/basket.ts", "--method", "clear", "--replacement", "return null;"]);
    expect(inside.out?.status).toBe("proven");
    expect(inside.out?.packageRoot).toBeUndefined();
  });

  it("stays without a runner when the target lies outside the test's package", () => {
    const repo = makeRepo(files());
    const { out } = prove(repo, ["--test", "packages/a/src/basket.test.ts", "--target", "packages/plain/src/other.ts", "--method", "clear", "--replacement", "return null;"]);
    expect(out?.proven).toBe(false);
    expect(out?.status).toBe("unrunnable");
    expect(out?.reason).toContain("no supported test runner found");
    expect(out?.packageRoot).toBeUndefined();
  });
});
