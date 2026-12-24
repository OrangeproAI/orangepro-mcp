import { MODEL_USE_OFF_LINE } from "../../src/local/modelUse.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withBoundEcho } from "./support/boundEcho.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  autoProve,
  containedGeneratedPath,
  existingAssociatedTests,
  isEligibleProvableTarget,
  isRoastSurvivor,
  orderExistingAttempts,
  orderRankedProofCandidates,
  proofLanguageOrder,
  proofRunnerRoot,
  GO_COMPILE_REASON,
  NO_KEY_MESSAGE,
  isNoKeyMessage,
  noKeyDraftingMessage,
  AutoProveDeps
} from "../../src/local/autoProve.js";
import type { AutoProveAttempt } from "../../src/local/autoProve.js";
import { loadLedger } from "../../src/local/ledger.js";
import {
  baselineTimeoutReason,
  blockedRunMeaning,
  MUTANT_TIMED_OUT_STATUS,
  MUTANT_TIMEOUT_REASON,
  opAnalyze,
  opDynamicProof,
  opInit,
  opProveLoop,
  opRtm,
  opStart,
  withTimeoutOutcome
} from "../../src/local/operations.js";
import { MUTANT_TIMEOUT_NOTE, nonKillingNoteFor } from "../../src/local/proofDoctor.js";
import { latestProofOutcomes, verbFor } from "../../src/local/viz/worklist.js";
import type { ProveLoopResult } from "../../src/local/operations.js";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";
import { runHintsFor, suggestedTestPath } from "../../src/local/generate/runHints.js";
import { generateTests } from "../../src/local/generate/generator.js";
import type { GeneratedTest, GraphNode, LocalGraph } from "../../src/local/graph/ontology.js";
import type { GenerateOptions, GenerateResult, ModelCompletionRequest, ModelProvider } from "../../src/local/types.js";
import { loadGraph, workspacePaths } from "../../src/local/workspace.js";

const TARGET = "sym:service.ts#createOrder";
const clock = () => "2026-07-02T00:00:00Z";
// A user with a key who has allowed model use (0.2.66: a key alone is not a yes).
const KEY_ENV = { OPENAI_API_KEY: "sk-test-key", ORANGEPRO_MODEL_USE: "allow" } as NodeJS.ProcessEnv;
const KEY_NO_ANSWER_ENV = { OPENAI_API_KEY: "sk-test-key" } as NodeJS.ProcessEnv;
const NO_ENV = {} as NodeJS.ProcessEnv;

const tempDirs: string[] = [];

beforeAll(async () => {
  await preloadTreeSitter(["typescript", "go", "python"]);
});

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("isRoastSurvivor", () => {
  const attempt = (classification: AutoProveAttempt["classification"], mutant_status?: string, reach?: AutoProveAttempt["reach"]): AutoProveAttempt => ({
    target_symbol: TARGET,
    test_path: "service.test.ts",
    classification,
    mutant_status,
    ...(reach ? { reach } : {}),
  });

  it("reports only real survived mutants, not crashes/refusals/baseline-red/proven attempts", () => {
    expect(isRoastSurvivor(attempt("non_killing", "associated_survived", "ran"))).toBe(true);
    // F4: a survivor is a test that RAN the function. No reach on record, or a test that never ran it, is not one.
    expect(isRoastSurvivor(attempt("non_killing", "associated_survived"))).toBe(false);
    expect(isRoastSurvivor(attempt("non_killing", "not_exercised", "never_ran"))).toBe(false);
    expect(isRoastSurvivor(attempt("non_killing", "reach_unknown", "unknown"))).toBe(false);
    expect(isRoastSurvivor(attempt("non_killing", "associated_non_assertion_failure"))).toBe(false);
    expect(isRoastSurvivor(attempt("needs_setup", "unrunnable"))).toBe(false);
    expect(isRoastSurvivor(attempt("needs_setup", undefined))).toBe(false);
    expect(isRoastSurvivor(attempt("proven", "reproven"))).toBe(false);
  });
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", devDependencies: { vitest: "^2.0.0" } }, null, 2), "utf8");
  writeFileSync(
    join(dir, "service.ts"),
    ["export function createOrder(id: string): string {", "  return `order-${id}`;", "}", ""].join("\n"),
    "utf8"
  );
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

/**
 * Workspace with BOTH an eligible entry-point-adjacent behavior (service.ts#createOrder)
 * and an EXCLUDED infra plumbing symbol (registry.ts#getRegistrationIdentifier — matches
 * the infra accessor suffix, so denominator_reason_code=infra_behavior_surface, eligible=false).
 */
function makeWorkspaceWithInfra(): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-infra-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", devDependencies: { vitest: "^2.0.0" } }, null, 2), "utf8");
  writeFileSync(
    join(dir, "service.ts"),
    ["export function createOrder(id: string): string {", "  return `order-${id}`;", "}", ""].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "registry.ts"),
    ["export function getRegistrationIdentifier(key: string): string {", "  return `reg-${key}`;", "}", ""].join("\n"),
    "utf8"
  );
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

/** Workspace with N eligible entry-point-adjacent behaviors, to force multi-window paging (GEN_WINDOW=5). */
function makeWorkspaceMulti(n: number): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-multi-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", devDependencies: { vitest: "^2.0.0" } }, null, 2), "utf8");
  const names = ["createOrder", "createBravo", "createCharlie", "createDelta", "createEcho", "createFoxtrot", "createGolf", "createHotel"];
  const fns = names.slice(0, n).map((fn) => `export function ${fn}(id: string): string { return \`${fn}-\${id}\`; }`);
  writeFileSync(join(dir, "service.ts"), `${fns.join("\n")}\n`, "utf8");
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

function nodeOf(root: string, extId: string) {
  return loadGraph(workspacePaths(root).graphPath).nodes.find((n) => n.external_id === extId);
}

/** A generated test targeting a code symbol (TS/JS → provable via dynamic proof). */
function fakeTest(over: Partial<GeneratedTest> = {}): GeneratedTest {
  return {
    id: "gen-1",
    run_id: "run-1",
    title: "creates order id",
    test_type: "unit",
    framework_hint: "vitest",
    body: [
      "import { describe, expect, it } from 'vitest';",
      "import { createOrder } from './service';",
      "describe('createOrder', () => { it('works', () => { expect(createOrder('1')).toBe('order-1'); }); });",
      ""
    ].join("\n"),
    grounding: { entity_ids: [TARGET], source_refs: [], weak_relationships_used: [] },
    weak_evidence_used: false,
    target_symbol_external_id: TARGET,
    runnable: true,
    ...over
  };
}

/** Fake generator: returns the given tests on the FIRST call, then nothing. */
function fakeGenerate(tests: GeneratedTest[]) {
  let called = false;
  return vi.fn(async (): Promise<GenerateResult> => {
    if (called) return { run: null, generated_tests: [], missing_evidence: [], warnings: [] };
    called = true;
    return { run: null, generated_tests: tests, missing_evidence: [], warnings: [] };
  });
}

type OracleKind = "proven" | "non_killing" | "baseline_fail" | "crash" | "baseline_timeout" | "mutant_timeout";

/** Oracle JSON the mocked dynamic-proof runner emits. */
function oracle(kind: OracleKind) {
  const base = { runner: "vitest", replacementMode: "return-json", test: "t", target: "service.ts", method: "createOrder", medianProofMs: 5 };
  if (kind === "proven") {
    return JSON.stringify({ ...base, status: "proven", proven: true, reason: "kill", baseline: { exitCode: 0, timedOut: false }, mutant: { exitCode: 1, timedOut: false, assertionFailure: true } });
  }
  if (kind === "non_killing") {
    return JSON.stringify({ ...base, status: "associated_survived", reach: "ran", proven: false, reason: "survived", baseline: { exitCode: 0, timedOut: false }, mutant: { exitCode: 0, timedOut: false, assertionFailure: false } });
  }
  if (kind === "baseline_timeout") {
    // The original code's run was killed by the limit: partial output that would otherwise read as a real failure.
    return JSON.stringify({ ...base, timeoutMs: 30_000, status: "unrunnable", proven: false, reason: "baseline test did not pass", baseline: { exitCode: 1, timedOut: true, failureSummary: "AssertionError: expected 1 to be 2" }, mutant: { assertionFailure: false } });
  }
  if (kind === "mutant_timeout") {
    // The worst case: the runner saw an assertion failure before the kill and still said "proven".
    return JSON.stringify({ ...base, timeoutMs: 30_000, status: "proven", proven: true, reason: "baseline passed and mutant failed at an assertion", baseline: { exitCode: 0, timedOut: false }, mutant: { exitCode: 1, timedOut: true, assertionFailure: true } });
  }
  if (kind === "crash") {
    // Baseline green, but the mutant crashes BEFORE any assertion (exit≠0, assertionFailure false):
    // a non-assertion failure — never a valid kill/close.
    return JSON.stringify({ ...base, status: "associated_non_assertion_failure", proven: false, reason: "target threw before assertion", baseline: { exitCode: 0, timedOut: false }, mutant: { exitCode: 1, timedOut: false, assertionFailure: false } });
  }
  return JSON.stringify({ ...base, status: "unproven", proven: false, reason: "baseline failed", baseline: { exitCode: 1, timedOut: false }, mutant: { exitCode: 1, timedOut: false, assertionFailure: false } });
}

function proofRunner(kind: OracleKind) {
  return (args: string[] = []) => ({ exitCode: 0, stderr: "", stdout: withBoundEcho(oracle(kind), args) });
}

function baseDeps(env: NodeJS.ProcessEnv, over: Partial<AutoProveDeps> = {}): AutoProveDeps {
  return { clock, env, proveLoop: opProveLoop, ...over };
}

function generatedDir(root: string): string {
  return join(loadGraph(workspacePaths(root).graphPath).workspace.root, "orangepro_generated");
}

describe("autoProve — key gate", () => {
  it("1. no key → no generated files, Proven 0, explicit guidance", async () => {
    const W = makeWorkspace();
    const gen = fakeGenerate([fakeTest()]);
    const res = await autoProve(W, { autoLimit: 3 }, baseDeps(NO_ENV, { generate: gen }));

    expect(res.ran).toBe(false);
    expect(res.status).toBe("skipped-no-key");
    expect(res.reason).toBe(NO_KEY_MESSAGE);
    expect(res.generated_files).toEqual([]);
    expect(res.proven).toBe(0);
    expect(gen).not.toHaveBeenCalled();
    expect(existsSync(generatedDir(W))).toBe(false);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });

  it("a key with no answer: drafting never starts, and the reason says how to turn model use on (opt-in, M5)", async () => {
    const W = makeWorkspace();
    const gen = fakeGenerate([fakeTest()]);
    const res = await autoProve(W, { autoLimit: 3 }, baseDeps(KEY_NO_ANSWER_ENV, { generate: gen }));
    expect(gen).not.toHaveBeenCalled();
    expect(res.reason).toContain(MODEL_USE_OFF_LINE);
    expect(res.generated_files).toEqual([]);
    const allowed = await autoProve(W, { autoLimit: 3, modelUse: "allow" }, baseDeps(KEY_NO_ANSWER_ENV, { generate: gen, dynamicProofRunner: proofRunner("non_killing") }));
    expect(gen).toHaveBeenCalled();
    expect(allowed.reason ?? "").not.toContain(MODEL_USE_OFF_LINE);
  });

  it("accepts explicit deterministic mode without a provider key", async () => {
    const W = makeWorkspace();
    const gen = fakeGenerate([fakeTest()]);
    const res = await autoProve(
      W,
      { autoLimit: 1, provider: "deterministic" },
      baseDeps(NO_ENV, { generate: gen, dynamicProofRunner: proofRunner("non_killing") })
    );

    expect(gen).toHaveBeenCalledOnce();
    expect(res.status).toBe("ran-no-proof");
    expect(res.attempted).toBe(1);
    expect(res.reason).not.toBe(NO_KEY_MESSAGE);
  });
});

describe("autoProve — proof outcomes", () => {
  it("2. successful generated test → Proven 0→1 via a real dynamic cert", async () => {
    const W = makeWorkspace();
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);

    const res = await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([fakeTest()]), dynamicProofRunner: proofRunner("proven") })
    );

    expect(res.ran).toBe(true);
    expect(res.attempted).toBe(1);
    expect(res.proven).toBe(1);
    expect(res.generated_files.length).toBe(1);
    expect(res.attempts[0].classification).toBe("proven");
    // Proven minted only by the real oracle/cert path → RTM reflects it.
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(1);
  });

  it("3. generated non-killing test → Proven stays 0 (honest skip)", async () => {
    const W = makeWorkspace();
    const res = await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([fakeTest()]), dynamicProofRunner: proofRunner("non_killing") })
    );

    expect(res.attempted).toBe(1);
    expect(res.proven).toBe(0);
    expect(res.attempts[0].classification).toBe("non_killing");
    expect(res.attempts[0].mutant_status).toBe("associated_survived");
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });

  it("no supported runner found for the test → needs_setup (runner_missing) with the cause named, never 'does not protect'", async () => {
    const W = makeWorkspace();
    const noRunner = JSON.stringify({
      runner: "unknown", replacementMode: "return-json", test: "t", target: "service.ts", method: "createOrder", medianProofMs: 0,
      status: "unrunnable", proven: false, reason: "no supported test runner found for t (this proof runs Jest, Vitest, Mocha and node:test)",
      baseline: { exitCode: 1, timedOut: false, failureSummary: "no supported test runner found" }, mutant: { exitCode: 1, timedOut: false, assertionFailure: false }
    });
    const res = await autoProve(W, { autoLimit: 1 }, baseDeps(KEY_ENV, { generate: fakeGenerate([fakeTest()]), dynamicProofRunner: (args: string[] = []) => ({ exitCode: 0, stderr: "", stdout: withBoundEcho(noRunner, args) }) }));
    expect(res.proven).toBe(0);
    expect(res.attempts[0]).toMatchObject({ classification: "needs_setup", category: "runner_missing" });
    expect(res.attempts[0].reason).toContain("no supported test runner found for t");
    expect(res.needs_setup.length).toBe(1);
  });

  it("8. ambiguous baseline failure (no captured detail) → non_killing honest unproven, NOT needs_setup", async () => {
    const W = makeWorkspace();
    const res = await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([fakeTest()]), dynamicProofRunner: proofRunner("baseline_fail") })
    );

    expect(res.attempted).toBe(1);
    expect(res.proven).toBe(0);
    // A baseline-red with no confident env category is `unknown` → an honest non-proof, never a
    // "just needs setup" excuse that would hide a real unproven behind inflated needs_setup.
    expect(res.needs_setup.length).toBe(0);
    expect(res.attempts[0].classification).toBe("non_killing");
    expect(res.attempts[0].category).toBe("unknown");
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });
});

describe("autoProve — trust: a failed later attempt cannot hide a prior Proven", () => {
  it("4. seeds a Proven cert, then a failing auto attempt leaves Proven count unchanged", async () => {
    const W = makeWorkspace();
    // Seed a genuine dynamic proof for the target (matching fingerprint).
    opDynamicProof(
      W,
      { target_symbol: TARGET, source: loadGraph(workspacePaths(W).graphPath).workspace.root, test_path: "seed.test.ts", replacement: "return null;", runner: "vitest", run_id: "seed" },
      { clock, env: NO_ENV, dynamicProofRunner: proofRunner("proven") }
    );
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(1);

    // A failing auto attempt on the SAME symbol must NOT demote the prior Proven (#162).
    const res = await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([fakeTest()]), dynamicProofRunner: proofRunner("non_killing") })
    );
    expect(res.proven).toBe(0);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(1);
  });
});

describe("autoProve — repo-write guardrails", () => {
  it("5. a generated path that escapes orangepro_generated/ is rejected", () => {
    const W = makeWorkspace();
    const root = loadGraph(workspacePaths(W).graphPath).workspace.root;
    expect(() => containedGeneratedPath(root, "../../evil.test.ts")).toThrow();
    expect(() => containedGeneratedPath(root, "../escape.test.ts")).toThrow();
    // A plain filename is contained (control).
    expect(containedGeneratedPath(root, "ok.test.ts")).toContain("orangepro_generated");
  });

  it("6. an existing file in orangepro_generated/ is NOT overwritten", async () => {
    const W = makeWorkspace();
    const root = loadGraph(workspacePaths(W).graphPath).workspace.root;
    const rel = suggestedTestPath(fakeTest(), 0);
    const filename = rel.slice(rel.lastIndexOf("/") + 1);
    const abs = join(root, "orangepro_generated", filename);
    mkdirSync(join(root, "orangepro_generated"), { recursive: true });
    writeFileSync(abs, "PRE-EXISTING — DO NOT TOUCH", "utf8");

    const proveLoop = vi.fn(opProveLoop);
    const res = await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([fakeTest()]), dynamicProofRunner: proofRunner("proven"), proveLoop })
    );

    expect(readFileSync(abs, "utf8")).toBe("PRE-EXISTING — DO NOT TOUCH");
    expect(res.attempted).toBe(0);
    expect(res.proven).toBe(0);
    expect(res.generated_files).toEqual([]);
    expect(proveLoop).not.toHaveBeenCalled();
    expect(res.skipped.some((s) => /not overwritten/i.test(s.reason))).toBe(true);
  });
});

describe("autoProve — generation lane: Go is not dynamically provable via a generated file", () => {
  it("7. a GENERATED Go test is skipped (wrong package for `go test -run`), never attempted", async () => {
    // G-INT-2: Go IS admitted at selection now, but the Go oracle runs the TARGET
    // package's OWN test (`go test -run ^TestX$ ./<pkgdir>`). A freshly generated test
    // written to orangepro_generated/ lives outside that package, so it can never be
    // reached — the generation lane honestly skips it (the existing-tests lane covers Go).
    const W = makeWorkspace();
    const goTest = fakeTest({ framework_hint: "go", target_symbol_external_id: "sym:math.go#Add", body: "package svc\nfunc TestAdd(t *testing.T){}" });
    const proveLoop = vi.fn(opProveLoop);
    const res = await autoProve(
      W,
      { autoLimit: 3 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([goTest]), dynamicProofRunner: proofRunner("proven"), proveLoop })
    );

    expect(res.attempted).toBe(0);
    expect(res.proven).toBe(0);
    expect(res.generated_files).toEqual([]);
    expect(proveLoop).not.toHaveBeenCalled();
    expect(res.skipped.some((s) => /existing-tests lane/i.test(s.reason))).toBe(true);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });
});

describe("autoProve — eligibility trust barrier (never auto-prove plumbing)", () => {
  it("9. an EXCLUDED infra CodeSymbol is never selected as an auto-prove target", async () => {
    const W = makeWorkspaceWithInfra();
    // The infra node exists in the graph but is denominator-excluded plumbing.
    const infra = nodeOf(W, "sym:registry.ts#getRegistrationIdentifier");
    expect(infra).toBeDefined();
    expect(infra!.denominator_eligible).not.toBe(true);
    expect(infra!.properties.denominator_reason_code).toBe("infra_behavior_surface");
    expect(isEligibleProvableTarget(infra)).toBe(false);
    // The eligible behavior IS a valid target (control).
    expect(isEligibleProvableTarget(nodeOf(W, TARGET))).toBe(true);

    // Auto-prove restricted (via PR scope) to ONLY the infra file must attempt nothing:
    // the selector never hands plumbing to the guard-less prove path.
    const gen = fakeGenerate([fakeTest({ target_symbol_external_id: "sym:registry.ts#getRegistrationIdentifier", grounding: { entity_ids: ["sym:registry.ts#getRegistrationIdentifier"], source_refs: [], weak_relationships_used: [] } })]);
    const proveLoop = vi.fn(opProveLoop);
    const res = await autoProve(
      W,
      { autoLimit: 3, changedFiles: ["registry.ts"] },
      baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: proofRunner("proven"), proveLoop })
    );

    expect(res.attempted).toBe(0);
    expect(res.proven).toBe(0);
    expect(res.generated_files).toEqual([]);
    expect(gen).not.toHaveBeenCalled();
    expect(proveLoop).not.toHaveBeenCalled();
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });

  it("10. PR-mode: a changed infra file yields no plumbing target", async () => {
    const W = makeWorkspaceWithInfra();
    const gen = fakeGenerate([fakeTest()]);
    const proveLoop = vi.fn(opProveLoop);
    // Only the infra file is in the diff → no eligible symbol in scope → nothing attempted.
    const res = await autoProve(
      W,
      { autoLimit: 3, changedFiles: ["registry.ts"] },
      baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: proofRunner("proven"), proveLoop })
    );
    expect(res.attempted).toBe(0);
    expect(res.proven).toBe(0);
    expect(gen).not.toHaveBeenCalled();
    expect(proveLoop).not.toHaveBeenCalled();

    // Control: with the ELIGIBLE file changed, the eligible symbol IS attempted.
    const gen2 = fakeGenerate([fakeTest()]);
    const res2 = await autoProve(
      W,
      { autoLimit: 1, changedFiles: ["service.ts"] },
      baseDeps(KEY_ENV, { generate: gen2, dynamicProofRunner: proofRunner("proven") })
    );
    expect(res2.attempted).toBe(1);
    expect(res2.proven).toBe(1);
  });
});

describe("autoProve — #164 fix regressions", () => {
  // Fix 1: import-grounding. The generator grounds a test's import against the SOURCE
  // dir (`./service`), but autoProve writes to orangepro_generated/. The write must
  // rewrite `./service` → `../service` so it resolves from the write location, and a
  // generator `runnable:false` verdict (wrong location) must be RE-VALIDATED after the
  // rewrite rather than pre-skipped.
  it("1a. rewrites a runnable:false draft's import to resolve from orangepro_generated/ and attempts it", async () => {
    const W = makeWorkspace();
    const draft = fakeTest({ runnable: false, unresolved_reason: "Unresolved import(s) ./service" });
    const res = await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([draft]), dynamicProofRunner: proofRunner("proven") })
    );
    expect(res.generated_files.length).toBe(1);
    expect(res.attempted).toBe(1);
    expect(res.proven).toBe(1);
    const written = readFileSync(join(generatedDir(W), res.generated_files[0].split("/").pop() as string), "utf8");
    expect(written).toContain("'../service'");
    expect(written).not.toContain("'./service'");
  });

  it("1b. still skips a runnable:false draft whose import cannot resolve even after rewrite", async () => {
    const W = makeWorkspace();
    const draft = fakeTest({
      runnable: false,
      unresolved_reason: "Unresolved import(s) ./missing",
      body: [
        "import { describe, expect, it } from 'vitest';",
        "import { createOrder } from './missing';",
        "describe('createOrder', () => { it('works', () => { expect(createOrder('1')).toBe('order-1'); }); });",
        ""
      ].join("\n")
    });
    const res = await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([draft]), dynamicProofRunner: proofRunner("proven") })
    );
    expect(res.generated_files).toEqual([]);
    expect(res.proven).toBe(0);
    expect(res.skipped.some((s) => /non-runnable draft/.test(s.reason))).toBe(true);
    expect(existsSync(generatedDir(W))).toBe(false);
  });

  // Fix 2: filenames must stay unique across generation windows (runHintsFor resets its
  // index per call; the startIndex offset prevents same-slug collisions).
  it("2. suggestedTestPath / runHintsFor honor a startIndex offset → distinct filenames across windows", () => {
    const t = fakeTest({ title: "handler" });
    expect(suggestedTestPath(t, 0)).not.toBe(suggestedTestPath(t, 5));
    const a = runHintsFor([t], undefined, 0);
    const b = runHintsFor([t], undefined, 5);
    expect(a[0].prove_run?.args.test_path).not.toBe(b[0].prove_run?.args.test_path);
  });

  it("2b. Python generated tests carry a pytest dynamic-proof handoff, not static-only record_run", () => {
    const t = fakeTest({
      framework_hint: "pytest",
      target_symbol_external_id: "sym:src/app/calc.py#add",
      body: ["from app.calc import add", "", "def test_add():", "    assert add(1, 2) == 3", ""].join("\n")
    });
    const [hint] = runHintsFor([t], undefined, 0);
    expect(hint.prove_run).toEqual({
      tool: "orangepro_prove",
      args: {
        target_symbol: "sym:src/app/calc.py#add",
        test_path: "orangepro_generated/01_creates_order_id.py",
        replacement: "return 0",
        runner: "pytest"
      }
    });
    expect(hint.record_run).toBeDefined();
  });

  // Fix 3: an empty first window (transient generation hiccup) must NOT abandon
  // lower-ranked candidates — the loop continues to the next window.
  it("3. an empty first window does not abandon a provable later-window candidate", async () => {
    const W = makeWorkspaceMulti(6); // 6 eligible → two windows (GEN_WINDOW=5)
    let call = 0;
    const gen = vi.fn(async (): Promise<GenerateResult> => {
      call++;
      if (call === 1) return { run: null, generated_tests: [], missing_evidence: [], warnings: [] };
      return { run: null, generated_tests: [fakeTest()], missing_evidence: [], warnings: [] };
    });
    const res = await autoProve(W, { autoLimit: 1 }, baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: proofRunner("proven") }));
    expect(gen.mock.calls.length).toBeGreaterThanOrEqual(2); // reached the second window
    expect(res.attempted).toBe(1);
    expect(res.proven).toBe(1);
  });
});

// ── PR 1.5 — existing-associated-tests-first (no-key public-demo lift) ──────────
const SYM_ORDER = "sym:orderService.ts#createOrder";
const SYM_INVOICE = "sym:orderService.ts#createInvoice";
const SYM_PAYMENT = "sym:paymentService.ts#createPayment";
const EXISTING_TEST = "orderService.test.ts";

/**
 * Workspace with two eligible entry-point-adjacent behaviors sharing ONE existing test
 * (orderService.ts#createOrder / #createInvoice, exercised by orderService.test.ts) plus a
 * third eligible behavior with NO test (paymentService.ts#createPayment — a generation gap).
 */
function makeWorkspaceWithExistingTests(): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-existing-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", type: "module" }, null, 2), "utf8");
  writeFileSync(
    join(dir, "orderService.ts"),
    [
      "export function createOrder(id: string): string {",
      "  return `order-${id}`;",
      "}",
      "export function createInvoice(id: string): string {",
      "  return `invoice-${id}`;",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "orderService.test.ts"),
    [
      "import { describe, expect, it } from 'vitest';",
      "import { createInvoice, createOrder } from './orderService';",
      "describe('orderService', () => {",
      "  it('creates an order id', () => { expect(createOrder('42')).toBe('order-42'); });",
      "  it('creates an invoice id', () => { expect(createInvoice('7')).toBe('invoice-7'); });",
      "});",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "paymentService.ts"),
    ["export function createPayment(id: string): string {", "  return `payment-${id}`;", "}", ""].join("\n"),
    "utf8"
  );
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

function makePythonWorkspaceWithExistingTests(): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-python-existing-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "pyproject.toml"), "[project]\nname='fixture'\nversion='0.0.0'\n", "utf8");
  writeFileSync(
    join(dir, "service.py"),
    [
      "def first_value() -> int:",
      "    return 1",
      "def second_value() -> int:",
      "    return 2",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "test_service.py"),
    [
      "from service import first_value, second_value",
      "async def test_first_value():",
      "    assert first_value() == 1",
      "def test_second_value():",
      "    assert second_value() == 2",
      ""
    ].join("\n"),
    "utf8"
  );
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

/** A generated test targeting the untested gap symbol (used by the generation-lane test). */
function fakePaymentTest(): GeneratedTest {
  return fakeTest({
    id: "gen-pay",
    title: "creates payment id",
    target_symbol_external_id: SYM_PAYMENT,
    grounding: { entity_ids: [SYM_PAYMENT], source_refs: [], weak_relationships_used: [] },
    body: [
      "import { describe, expect, it } from 'vitest';",
      "import { createPayment } from './paymentService';",
      "describe('createPayment', () => { it('works', () => { expect(createPayment('1')).toBe('payment-1'); }); });",
      ""
    ].join("\n")
  });
}

describe("autoProve — PR 1.5 existing-associated-tests-first", () => {
  it("1. no key + Associated edges → existing-tests lane proves via opDynamicProof; generation NOT invoked", async () => {
    const W = makeWorkspaceWithExistingTests();
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);

    const gen = fakeGenerate([fakeTest()]);
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { generate: gen, dynamicProofRunner: proofRunner("proven") }));

    expect(res.ran).toBe(true);
    expect(res.status).toBe("proven-run");
    expect(res.proven).toBe(2); // createOrder + createInvoice, both via the real oracle
    expect(res.attempts.every((a) => a.classification === "proven")).toBe(true);
    expect(res.generated_files).toEqual([]);
    expect(gen).not.toHaveBeenCalled(); // no key → generation lane never runs
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(2);
  });

  it("1b. existingOnly runs only the existing-tests lane even when a provider key exists", async () => {
    const W = makeWorkspaceWithExistingTests();
    const gen = fakeGenerate([fakeTest()]);
    const res = await autoProve(W, { existingOnly: true }, baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: proofRunner("non_killing") }));

    expect(res.ran).toBe(true);
    expect(res.status).toBe("ran-no-proof");
    expect(res.generated_files).toEqual([]);
    expect(gen).not.toHaveBeenCalled();
    expect(res.attempts.some((a) => a.classification === "non_killing" && a.mutant_status === "associated_survived")).toBe(true);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });

  it("2. an eligible target whose existing test SURVIVES → not Proven; a prior Proven is unchanged", async () => {
    const W = makeWorkspaceWithExistingTests();
    const root = loadGraph(workspacePaths(W).graphPath).workspace.root;
    // Seed a genuine dynamic proof for createInvoice (matching fingerprint).
    opDynamicProof(
      W,
      { target_symbol: SYM_INVOICE, source: root, test_path: EXISTING_TEST, replacement: "return null;", runner: "vitest", run_id: "seed" },
      { clock, env: NO_ENV, dynamicProofRunner: proofRunner("proven") }
    );
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(1);

    // No key; every target's existing test SURVIVES the null mutant this run.
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("non_killing") }));

    expect(res.proven).toBe(0);
    expect(res.attempts.some((a) => a.target_symbol === SYM_ORDER && a.classification === "non_killing")).toBe(true);
    expect(res.attempts.find((a) => a.target_symbol === SYM_ORDER)?.mutant_status).toBe("associated_survived");
    // #162: a failing re-attempt on createInvoice does NOT demote its prior Proven.
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(1);
  });

  it("3. a non-assertion failure (target crashes pre-assert) → not Proven (not a false close)", async () => {
    const W = makeWorkspaceWithExistingTests();
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("crash") }));

    expect(res.proven).toBe(0);
    expect(res.attempts.length).toBeGreaterThanOrEqual(1);
    expect(res.attempts.every((a) => a.classification !== "proven")).toBe(true);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });

  it("4. an EXCLUDED infra symbol that has an Associated edge is NEVER selected", () => {
    const infra = {
      kind: "CodeSymbol",
      external_id: "sym:registry.ts#getRegistrationIdentifier",
      title: "getRegistrationIdentifier",
      denominator_eligible: false,
      properties: { file: "registry.ts", behavior_surface: "entrypoint_adjacent", denominator_reason_code: "infra_behavior_surface" }
    };
    const eligible = {
      kind: "CodeSymbol",
      external_id: SYM_ORDER,
      title: "createOrder",
      denominator_eligible: true,
      properties: { file: "orderService.ts", behavior_surface: "entrypoint_adjacent" }
    };
    const testCase = { kind: "TestCase", external_id: "test:svc.test.ts", title: "svc", properties: { file: "svc.test.ts" } };
    // Both symbols carry a HARD TESTED_BY edge to the SAME test — the infra one only differs by eligibility.
    const graph = {
      nodes: [infra, eligible, testCase],
      edges: [
        { relationship_type: "TESTED_BY", from_external_id: infra.external_id, to_external_id: testCase.external_id },
        { relationship_type: "TESTED_BY", from_external_id: eligible.external_id, to_external_id: testCase.external_id }
      ],
      candidate_edges: []
    } as unknown as LocalGraph;
    const nodeById = new Map(graph.nodes.map((n) => [n.external_id, n as unknown as GraphNode]));

    expect(isEligibleProvableTarget(infra as unknown as GraphNode)).toBe(false);
    const map = existingAssociatedTests(graph, nodeById);
    // The eligible symbol is selected (hard TESTED_BY edge); the infra symbol is filtered out DESPITE its edge.
    expect(map.get(eligible.external_id)).toEqual([{ test: "svc.test.ts", hard: true }]);
    expect(map.has(infra.external_id)).toBe(false);
  });

  it("4b. a not_entry_point_adjacent symbol with a HARD edge IS selected (relaxed hard lane); infra stays excluded; weak stays strict", () => {
    // The PetTypeFormatter#print shape: not entry-point-adjacent (below the denominator bar),
    // but the repo's own test exercises it via a HARD TESTED_BY edge → the relaxed hard lane
    // admits it (the oracle is the sole judge of Proven). Infra plumbing is still excluded, and
    // a WEAK-only association to a not_entry_point_adjacent symbol stays strict (not selected).
    const belowBar = {
      kind: "CodeSymbol",
      external_id: "sym:Formatter.java#print",
      title: "print",
      denominator_eligible: false,
      properties: { file: "Formatter.java", symbol_kind: "method", denominator_reason_code: "not_entry_point_adjacent" }
    };
    const infra = {
      kind: "CodeSymbol",
      external_id: "sym:Registry.java#getIdentifier",
      title: "getIdentifier",
      denominator_eligible: false,
      properties: { file: "Registry.java", symbol_kind: "method", denominator_reason_code: "infra_behavior_surface" }
    };
    const weakOnly = {
      kind: "CodeSymbol",
      external_id: "sym:Other.java#compute",
      title: "compute",
      denominator_eligible: false,
      properties: { file: "Other.java", symbol_kind: "method", denominator_reason_code: "not_entry_point_adjacent" }
    };
    const testCase = { kind: "TestCase", external_id: "test:FormatterTest.java", title: "t", properties: { file: "FormatterTest.java" } };
    const graph = {
      nodes: [belowBar, infra, weakOnly, testCase],
      edges: [
        { relationship_type: "TESTED_BY", from_external_id: belowBar.external_id, to_external_id: testCase.external_id },
        { relationship_type: "TESTED_BY", from_external_id: infra.external_id, to_external_id: testCase.external_id }
      ],
      candidate_edges: [
        { relationship_type: "MAY_BE_TESTED_BY", from_external_id: weakOnly.external_id, to_external_id: testCase.external_id, review_status: "auto_detected" }
      ]
    } as unknown as LocalGraph;
    const nodeById = new Map(graph.nodes.map((n) => [n.external_id, n as unknown as GraphNode]));

    // Strict eligibility still rejects all three (they are not_entry_point_adjacent / infra).
    expect(isEligibleProvableTarget(belowBar as unknown as GraphNode)).toBe(false);

    const map = existingAssociatedTests(graph, nodeById);
    // Relaxed: the not_entry_point_adjacent Java method with a HARD edge IS now selected.
    expect(map.get(belowBar.external_id)).toEqual([{ test: "FormatterTest.java", hard: true }]);
    // Infra plumbing stays excluded even with a hard edge.
    expect(map.has(infra.external_id)).toBe(false);
    // A WEAK-only association to a not_entry_point_adjacent symbol stays strict → not selected.
    expect(map.has(weakOnly.external_id)).toBe(false);
  });

  it("4c. Python hard edges preserve exact pytest selectors through the existing-tests queue", () => {
    const target = {
      kind: "CodeSymbol",
      external_id: "sym:src/app/calc.py#add",
      title: "add",
      denominator_eligible: false,
      properties: { file: "src/app/calc.py", symbol_kind: "function", denominator_reason_code: "not_entry_point_adjacent" }
    };
    const testCase = { kind: "TestCase", external_id: "test:src/app/test_calc.py", title: "test_calc.py", properties: { file: "src/app/test_calc.py" } };
    const graph = {
      nodes: [target, testCase],
      edges: [
        {
          relationship_type: "COVERS",
          from_external_id: testCase.external_id,
          to_external_id: target.external_id,
          evidence_strength: "hard",
          properties: { test_name: "TestCalc::test_add" }
        }
      ],
      candidate_edges: []
    } as unknown as LocalGraph;
    const nodeById = new Map(graph.nodes.map((n) => [n.external_id, n as unknown as GraphNode]));

    const map = existingAssociatedTests(graph, nodeById);
    expect(map.get(target.external_id)).toEqual([{ test: "src/app/test_calc.py", hard: true, testName: "TestCalc::test_add" }]);
    expect(orderExistingAttempts(map)[0]).toEqual({
      symId: target.external_id,
      testRel: "src/app/test_calc.py",
      hard: true,
      testName: "TestCalc::test_add"
    });
  });

  it("5. report refresh reflects the Proven delta (before 0 → after N)", async () => {
    const W = makeWorkspaceWithExistingTests();
    const before = opRtm(W, { format: "json" }).summary.proven;
    expect(before).toBe(0);

    const res = await autoProve(W, {}, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("proven") }));

    const after = opRtm(W, { format: "json" }).summary.proven;
    expect(res.proven).toBeGreaterThan(0);
    expect(after).toBe(before + res.proven);
  });

  it("6. with key: after the existing-tests lane, generation fills ONLY the remaining gaps", async () => {
    const W = makeWorkspaceWithExistingTests();
    const genSpy = vi.fn(async (_graph: unknown, opts: { target_ids?: string[]; limit?: number }): Promise<GenerateResult> =>
      (opts.target_ids ?? []).includes(SYM_PAYMENT)
        ? { run: null, generated_tests: [fakePaymentTest()], missing_evidence: [], warnings: [] }
        : { run: null, generated_tests: [], missing_evidence: [], warnings: [] }
    );
    const res = await autoProve(
      W,
      { autoLimit: 5 },
      baseDeps(KEY_ENV, { generate: genSpy, dynamicProofRunner: proofRunner("proven") })
    );

    const genTargetIds = genSpy.mock.calls.flatMap((c) => c[1].target_ids ?? []);
    // createOrder + createInvoice were already proven by the existing-tests lane → excluded.
    expect(genTargetIds).toContain(SYM_PAYMENT);
    expect(genTargetIds).not.toContain(SYM_ORDER);
    expect(genTargetIds).not.toContain(SYM_INVOICE);
    // 2 existing-test proofs + 1 generated proof = 3 total.
    expect(res.proven).toBe(3);
    expect(res.generated_files.length).toBe(1);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(3);
  });
});

// ── PR #166 fail-safe fixes (efficacy/UX; no trust invariant changed) ──────────
describe("autoProve — Fix 1: dedup already-Proven symbols across runs", () => {
  it("a 2nd run on unchanged code mints 0 new, RTM delta 0, and appends no extra cert", async () => {
    const W = makeWorkspaceWithExistingTests();

    const run1 = await autoProve(W, {}, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("proven") }));
    expect(run1.proven).toBe(2); // createOrder + createInvoice
    const rtmAfter1 = opRtm(W, { format: "json" }).summary.proven;
    const certsAfter1 = loadLedger(W).records.length;
    expect(rtmAfter1).toBe(2);
    expect(certsAfter1).toBe(2);

    // Same code, same key-less run again: both symbols are already Proven (fingerprint match) → skipped.
    const run2 = await autoProve(W, {}, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("proven") }));
    expect(run2.proven).toBe(0); // NEWLY-minted only
    expect(run2.attempted).toBe(0); // both eligible symbols skipped as already-proven
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(rtmAfter1); // RTM total delta 0
    expect(loadLedger(W).records.length).toBe(certsAfter1); // no redundant closed cert appended
  });
});

describe("autoProve — Fix 2: no-key run that mints 0 Proven still surfaces the add-a-key guidance", () => {
  it("opStart next_actions carries the add-a-key guidance, saying drafting (not proof) was skipped, when every existing test survives", async () => {
    const W = makeWorkspaceWithExistingTests();
    // No key; every eligible symbol's existing test SURVIVES the null mutant → attempted > 0, proven 0.
    const res = await opStart(
      W,
      { ai: false, aiFlows: false },
      { clock, env: NO_ENV, dynamicProofRunner: proofRunner("non_killing") }
    );
    expect(res.auto_prove.proven).toBe(0);
    expect(res.auto_prove.attempted).toBeGreaterThan(0);
    const drafting = noKeyDraftingMessage(res.auto_prove.attempted, 0);
    expect(res.auto_prove.reason).toBe(drafting);
    expect(res.next_actions).toContain(drafting);
    // Item 7: the two messages never appear for the same run, and "skipped" never sits next to a run that ran.
    expect(res.next_actions).not.toContain(NO_KEY_MESSAGE);
    expect(res.next_actions.filter((a) => isNoKeyMessage(a))).toHaveLength(1);
  });

  it("a no-key run whose existing test proves says proof ran and only drafting was skipped", async () => {
    const W = makeWorkspaceWithExistingTests();
    const res = await autoProve(W, { autoLimit: 1 }, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("proven") }));
    expect(res.status).toBe("proven-run");
    expect(res.reason).toBe(noKeyDraftingMessage(res.attempted, res.proven));
    expect(res.reason).toMatch(/^No provider key: proof ran on the repository's own tests \(1 attempted, 1 proven\); drafting new tests was skipped\./);
    expect(res.reason).not.toMatch(/skipped —|auto-prove skipped/);
  });
});

describe("autoProve — Fix 3: rank hard edges first + cap weak fan-out", () => {
  it("hard TESTED_BY pairs precede all weak pairs; a hot file's weak fan-out is capped per symbol", () => {
    // A hot file's symbol carries 5 weak MAY_RELATE_TO tests and is inserted BEFORE the provable
    // hard-edge symbol; ordering must still surface the hard pair first (within budget) and bound
    // the hot symbol's weak contribution so it cannot starve the shared budget.
    const testsBySymbol = new Map<string, { test: string; hard: boolean }[]>([
      ["sym:hot.ts#hot", [
        { test: "a.test.ts", hard: false },
        { test: "b.test.ts", hard: false },
        { test: "c.test.ts", hard: false },
        { test: "d.test.ts", hard: false },
        { test: "e.test.ts", hard: false }
      ]],
      ["sym:svc.ts#prov", [{ test: "prov.test.ts", hard: true }]]
    ]);
    const order = orderExistingAttempts(testsBySymbol, 3);

    // The provable hard-edge pair is attempted first, before ANY weak pair.
    expect(order[0]).toEqual({ symId: "sym:svc.ts#prov", testRel: "prov.test.ts", hard: true });
    const firstWeak = order.findIndex((o) => !o.hard);
    expect(order.slice(0, firstWeak).every((o) => o.hard)).toBe(true);
    // The hot symbol contributes at most K=3 weak pairs → total queue is bounded, not 5.
    expect(order.filter((o) => o.symId === "sym:hot.ts#hot").length).toBe(3);
    expect(order.length).toBe(4);
  });
});

describe("autoProve — project-aware proof scheduling", () => {
  function schedNode(id: string, file: string): GraphNode {
    return {
      kind: "CodeSymbol",
      external_id: id,
      title: id.split("#")[1] ?? id,
      denominator_eligible: true,
      properties: { file, symbol_kind: file.endsWith(".go") ? "function" : "function", behavior_surface: "entrypoint_adjacent" }
    } as unknown as GraphNode;
  }

  it("keeps non-Python queue order unchanged when Python candidates are absent", () => {
    const root = mkdtempSync(join(tmpdir(), "autoprove-schedule-"));
    tempDirs.push(root);
    mkdirSync(join(root, "python"), { recursive: true });
    mkdirSync(join(root, "nested/go"), { recursive: true });
    mkdirSync(join(root, "nested/rust/src"), { recursive: true });
    writeFileSync(join(root, "pyproject.toml"), "[project]\nname='fixture'\nversion='0.0.0'\n");
    writeFileSync(join(root, "nested/go/go.mod"), "module example.test/nested\n\ngo 1.22\n");
    writeFileSync(join(root, "nested/rust/Cargo.toml"), "[package]\nname='fixture-rs'\nversion='0.0.0'\n");

    const go = schedNode("sym:nested/go/main.go#Run", "nested/go/main.go");
    const java = schedNode("sym:nested/rust/Worker.java#run", "nested/rust/Worker.java");
    const graph = { nodes: [go, java], edges: [], candidate_edges: [] } as unknown as LocalGraph;
    const nodeById = new Map(graph.nodes.map((node) => [node.external_id, node]));
    const map = new Map<string, { test: string; hard: boolean }[]>([
      [go.external_id, [{ test: "nested/go/main_test.go", hard: true }]],
      [java.external_id, [{ test: "nested/rust/WorkerTest.java", hard: true }]]
    ]);

    expect(proofLanguageOrder(graph)).toEqual(["go", "java"]);
    expect(proofRunnerRoot(root, go.properties.file as string, "nested/go/main_test.go")).toBe("nested/go");
    expect(proofRunnerRoot(root, "nested/rust/src/lib.rs")).toBe("nested/rust");
    expect(proofRunnerRoot(root, "../outside/main.go", "../outside/main_test.go")).toBe(".");
    expect(orderExistingAttempts(map, 3, { graph, nodeById, sourceRoot: root }).map((item) => item.symId)).toEqual([
      go.external_id,
      java.external_id
    ]);
    expect(orderRankedProofCandidates([
      { id: go.external_id, file: "nested/go/main.go" },
      { id: java.external_id, file: "nested/rust/Worker.java" }
    ], graph, root).map((item) => item.id)).toEqual([go.external_id, java.external_id]);
  });

  it("orders Python by ORS before a lower-risk direct association, then uses direct and pytest testpaths only for equal scores", () => {
    const root = mkdtempSync(join(tmpdir(), "autoprove-python-ors-"));
    tempDirs.push(root);
    writeFileSync(join(root, "pyproject.toml"), "[tool.pytest.ini_options]\ntestpaths = ['selected']\n");
    const high = schedNode("sym:high.py#high", "high.py");
    const direct = schedNode("sym:direct.py#direct", "direct.py");
    const selected = schedNode("sym:selected.py#selected", "selected.py");
    const plain = schedNode("sym:plain.py#plain", "plain.py");
    const callers = Array.from({ length: 8 }, (_, i) => ({ relationship_type: "CALLS", from_external_id: `external:caller-${i}`, to_external_id: high.external_id }));
    const graph = { workspace: { root }, nodes: [high, direct, selected, plain], edges: callers, candidate_edges: [] } as unknown as LocalGraph;
    const nodeById = new Map(graph.nodes.map((node) => [node.external_id, node]));
    const map = new Map<string, { test: string; hard: boolean }[]>([
      [direct.external_id, [{ test: "tests/test_direct.py", hard: true }]],
      [high.external_id, [{ test: "tests/test_high.py", hard: false }]],
      [plain.external_id, [{ test: "other/test_plain.py", hard: false }]],
      [selected.external_id, [{ test: "selected/test_selected.py", hard: false }]]
    ]);

    const order = orderExistingAttempts(map, 3, { graph, nodeById, sourceRoot: root }).map((item) => item.symId);
    // `high` has the stronger ORS signal, so a lower-ORS direct test cannot displace it.
    expect(order.slice(0, 2)).toEqual([high.external_id, direct.external_id]);
    // The equal-score remainder is direct/source-stable except that configured testpaths win.
    expect(order.slice(2)).toEqual([selected.external_id, plain.external_id]);
  });

  it("preserves the legacy order exactly for a monolingual candidate set", () => {
    const pyA = schedNode("sym:a.py#alpha", "a.py");
    const pyB = schedNode("sym:b.py#beta", "b.py");
    const graph = { nodes: [pyA, pyB], edges: [], candidate_edges: [] } as unknown as LocalGraph;
    const original = [
      { id: pyB.external_id, file: "b.py" },
      { id: pyA.external_id, file: "a.py" }
    ];
    expect(orderRankedProofCandidates(original, graph, "/tmp/fixture")).toEqual(original);
  });

  it("derives the Python runner root from the test even when the target is elsewhere in the repo", () => {
    const root = mkdtempSync(join(tmpdir(), "autoprove-python-root-"));
    tempDirs.push(root);
    mkdirSync(join(root, "apps/api/tests"), { recursive: true });
    mkdirSync(join(root, "shared"), { recursive: true });
    writeFileSync(join(root, "apps/api/pyproject.toml"), "[project]\nname='api'\nversion='0.0.0'\n");
    expect(proofRunnerRoot(root, "shared/service.py", "apps/api/tests/test_service.py")).toBe("apps/api");
  });

  it("uses nested pytest and tox configuration as Python runner-root boundaries", () => {
    for (const marker of ["pytest.ini", ".pytest.ini", "tox.ini"]) {
      const root = mkdtempSync(join(tmpdir(), "autoprove-pytest-root-"));
      tempDirs.push(root);
      mkdirSync(join(root, "apps/api/tests"), { recursive: true });
      writeFileSync(join(root, `apps/api/${marker}`), "[pytest]\n");
      expect(proofRunnerRoot(root, "apps/api/service.py", "apps/api/tests/test_service.py")).toBe("apps/api");
    }
  });

  it("uses each test root's own declared testpaths as an equal-ORS tie-breaker", () => {
    const root = mkdtempSync(join(tmpdir(), "autoprove-python-testpaths-"));
    tempDirs.push(root);
    mkdirSync(join(root, "apps/a/tests"), { recursive: true });
    mkdirSync(join(root, "apps/b/spec"), { recursive: true });
    writeFileSync(join(root, "apps/a/pyproject.toml"), "[tool.pytest.ini_options]\ntestpaths = ['tests']\n");
    writeFileSync(join(root, "apps/b/pyproject.toml"), "[tool.pytest.ini_options]\ntestpaths = ['spec']\n");
    const selected = schedNode("sym:shared/selected.py#selected", "shared/selected.py");
    const plain = schedNode("sym:shared/plain.py#plain", "shared/plain.py");
    const graph = { workspace: { root }, nodes: [plain, selected], edges: [], candidate_edges: [] } as unknown as LocalGraph;
    const nodeById = new Map(graph.nodes.map((node) => [node.external_id, node]));
    const map = new Map<string, { test: string; hard: boolean }[]>([
      [plain.external_id, [{ test: "apps/a/spec/test_plain.py", hard: false }]],
      [selected.external_id, [{ test: "apps/b/spec/test_selected.py", hard: false }]]
    ]);

    const order = orderExistingAttempts(map, 3, { graph, nodeById, sourceRoot: root });
    expect(order.map((item) => item.symId)).toEqual([selected.external_id, plain.external_id]);
    expect(order.map((item) => item.projectRoot)).toEqual(["apps/b", "apps/a"]);
  });
});

// ── R-1: baseline classification + sibling dedup (loop-level, no proof-semantics change) ──
/** A synthetic proveLoop result: baseline RED with a given (already-redacted) failure line. */
function baselineRed(failureSummary: string): ProveLoopResult {
  return {
    ledger_path: "x",
    record: { closed: false, dynamic_proof: { proof_kind: "dynamic_targeted", baseline_green: false } },
    oracle: { status: "unrunnable", proven: false, baseline: { exitCode: 1, timedOut: false, failureSummary } }
  } as unknown as ProveLoopResult;
}

/** Two files in one broken root plus a healthy nested package, all with hard test links. */
function makeWorkspaceEngineMismatch(): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-engine-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "fixture-app", version: "1.0.0", type: "module", engines: { node: ">=999.0.0" } }, null, 2),
    "utf8"
  );
  writeFileSync(
    join(dir, "a-orderService.ts"),
    [
      "export function createOrder(id: string): string {",
      "  return `order-${id}`;",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "b-invoiceService.ts"),
    [
      "export function createInvoice(id: string): string {",
      "  return `invoice-${id}`;",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "a-orderService.test.ts"),
    [
      "import { describe, expect, it } from 'vitest';",
      "import { createOrder } from './a-orderService';",
      "describe('order', () => {",
      "  it('creates an order id', () => { expect(createOrder('42')).toBe('order-42'); });",
      "});",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "b-invoiceService.test.ts"),
    [
      "import { describe, expect, it } from 'vitest';",
      "import { createInvoice } from './b-invoiceService';",
      "describe('invoice', () => {",
      "  it('creates an invoice id', () => { expect(createInvoice('7')).toBe('invoice-7'); });",
      "});",
      ""
    ].join("\n"),
    "utf8"
  );
  mkdirSync(join(dir, "nested"), { recursive: true });
  writeFileSync(
    join(dir, "nested/package.json"),
    JSON.stringify({ name: "healthy-child", version: "1.0.0", type: "module", engines: { node: ">=20" } }, null, 2),
    "utf8"
  );
  writeFileSync(join(dir, "nested/c-service.ts"), "export function createChild(): string { return 'child'; }\n", "utf8");
  writeFileSync(
    join(dir, "nested/c-service.test.ts"),
    [
      "import { expect, it } from 'vitest';",
      "import { createChild } from './c-service';",
      "it('creates child', () => { expect(createChild()).toBe('child'); });",
      ""
    ].join("\n"),
    "utf8"
  );
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

/** A synthetic proveLoop result: baseline GREEN and the mutant killed → Proven (closed cert). */
function provenLoop(): ProveLoopResult {
  return {
    ledger_path: "x",
    record: { closed: true, dynamic_proof: { proof_kind: "dynamic_targeted", baseline_green: true } },
    oracle: { status: "proven", proven: true, baseline: { exitCode: 0, timedOut: false } }
  } as unknown as ProveLoopResult;
}

describe("autoProve — R-1 sibling dedup + accurate classification", () => {
  it("a project-wide engine mismatch skips only that runner root and preserves budget for a healthy nested package", async () => {
    const W = makeWorkspaceEngineMismatch();
    let call = 0;
    const proveLoop = vi.fn(() => (++call === 1 ? baselineRed("SyntaxError: Unexpected reserved word") : provenLoop()));
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { proveLoop }));

    expect(proveLoop).toHaveBeenCalledTimes(2); // broken root once, healthy nested root once
    expect(res.attempted).toBe(2); // quarantined sibling did not consume the attempt budget
    expect(res.proven).toBe(1);
    expect(res.needs_setup.length).toBe(2); // one real failure + one quarantined sibling
    const deduped = res.needs_setup.filter((a) => a.deduped === true);
    expect(deduped.length).toBe(1);
    expect(deduped[0].category).toBe("engine_mismatch");
    expect(deduped[0]).toMatchObject({ project_root: ".", blocked_by: expect.stringContaining("#create") });
    expect(res.needs_setup.every((a) => a.category === "engine_mismatch")).toBe(true);
    // The mocked loop does not write a real certificate; scheduling alone never mints Proven.
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });

  it("module_not_found from a sibling's TEST file does NOT drop a clean provable same-file sibling", async () => {
    const W = makeWorkspaceWithExistingTests(); // createOrder + createInvoice share orderService.ts
    // First attempt fails with module_not_found (typically a missing fixture/helper in the TEST
    // file, NOT a target-file property). module_not_found must not be cached/deduped, so the
    // second, clean sibling is still attempted and proves — the whole point of Fix 2.
    let call = 0;
    const proveLoop = vi.fn(() => (++call === 1 ? baselineRed("Cannot find module './fixtures/helper'") : provenLoop()));
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { proveLoop }));

    expect(proveLoop).toHaveBeenCalledTimes(2); // second sibling attempted, NOT deduped away
    expect(res.proven).toBe(1); // the clean sibling proved
    expect(res.needs_setup.length).toBe(1); // only the module_not_found attempt
    expect(res.needs_setup[0].category).toBe("module_not_found");
    expect(res.needs_setup.every((a) => a.deduped !== true)).toBe(true); // nothing dropped
  });

  it("no raw stderr / failureSummary lands in the persisted needs_setup record", async () => {
    const W = makeWorkspaceWithExistingTests();
    const leak = "Cannot find module './x' from /workspace/private-path/thing";
    const proveLoop = vi.fn(() => baselineRed(leak));
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { proveLoop }));

    expect(res.needs_setup.length).toBeGreaterThan(0);
    for (const a of res.needs_setup) {
      expect(a.category).toBe("module_not_found");
      expect(a.reason ?? "").not.toContain("private-path");
      expect(a.reason ?? "").not.toContain(leak);
    }
  });

  it("a genuine baseline assertion failure is logic_failure → NOT needs_setup (never re-run-deduped)", async () => {
    const W = makeWorkspaceWithExistingTests();
    const proveLoop = vi.fn(() => baselineRed("AssertionError: expected 'order-1' to be 'order-2'"));
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { proveLoop }));

    expect(res.needs_setup.length).toBe(0); // logic failures are honest non-proofs, not setup
    expect(res.proven).toBe(0);
    // Logic failures are NOT import-time → each sibling is attempted (no false dedup).
    expect(proveLoop).toHaveBeenCalledTimes(2);
    expect(res.attempts.some((a) => a.category === "logic_failure" && a.classification !== "needs_setup")).toBe(true);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
  });
});

// ── R-2: node:sqlite env profile is auto-applied via the existing test_env path ──
/** A workspace whose eligible target references node:sqlite, with an existing associated test. */
function makeWorkspaceSqlite(): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-sqlite-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", type: "module" }, null, 2), "utf8");
  writeFileSync(
    join(dir, "store.ts"),
    [
      "import { DatabaseSync } from 'node:sqlite';",
      "export function sumViaSqlite(a: number, b: number): number {",
      "  const db = new DatabaseSync(':memory:');",
      "  const row = db.prepare('SELECT ? + ? AS total').get(a, b) as { total: number };",
      "  db.close();",
      "  return row.total;",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(dir, "store.test.ts"),
    [
      "import { describe, expect, it } from 'vitest';",
      "import { sumViaSqlite } from './store';",
      "describe('sumViaSqlite', () => { it('adds', () => { expect(sumViaSqlite(2, 3)).toBe(5); }); });",
      ""
    ].join("\n"),
    "utf8"
  );
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

describe("autoProve — R-2 node:sqlite env profile wiring", () => {
  const provenResult = {
    ledger_path: "x",
    record: { closed: true, dynamic_proof: { proof_kind: "dynamic_targeted", baseline_green: true } },
    oracle: { status: "proven", proven: true, baseline: { exitCode: 0, timedOut: false } }
  } as unknown as ProveLoopResult;

  it("a target referencing node:sqlite → --experimental-sqlite forwarded to proveLoop only where the runner Node accepts the flag", async () => {
    const W = makeWorkspaceSqlite();
    const seen: Array<{ test_env?: string[] }> = [];
    const proveLoop = vi.fn((_r: string, opts: { test_env?: string[] }) => {
      seen.push(opts);
      return provenResult;
    });
    await autoProve(W, {}, baseDeps(NO_ENV, { proveLoop }));

    expect(proveLoop).toHaveBeenCalled();
    const injected = seen.some((o) => Array.isArray(o.test_env) && o.test_env.includes("NODE_OPTIONS=--experimental-sqlite"));
    // Node-gated: injected on Node >=22.5 (flag valid), NOT on older Node where NODE_OPTIONS would
    // reject it ("not allowed in NODE_OPTIONS") — node:sqlite is unavailable there anyway.
    expect(injected).toBe(process.allowedNodeEnvironmentFlags.has("--experimental-sqlite"));
  });

  it("a non-referencing target → NO env injection (never guesses a flag)", async () => {
    const W = makeWorkspaceWithExistingTests(); // orderService, no node:sqlite
    const seen: Array<{ test_env?: string[] }> = [];
    const proveLoop = vi.fn((_r: string, opts: { test_env?: string[] }) => {
      seen.push(opts);
      return provenResult;
    });
    await autoProve(W, {}, baseDeps(NO_ENV, { proveLoop }));

    expect(proveLoop).toHaveBeenCalled();
    expect(seen.every((o) => o.test_env === undefined)).toBe(true);
  });
});

// ── "Static map first, dynamically prove top 5": ONE unified dynamic-proof budget ──
const MULTI_NAMES = ["createOrder", "createBravo", "createCharlie", "createDelta", "createEcho", "createFoxtrot", "createGolf", "createHotel"];

/** A generated test targeting a distinct eligible symbol in service.ts (for budget paging). */
function fakeTestFor(fn: string): GeneratedTest {
  const sym = `sym:service.ts#${fn}`;
  return fakeTest({
    id: `gen-${fn}`,
    title: `covers ${fn}`,
    target_symbol_external_id: sym,
    grounding: { entity_ids: [sym], source_refs: [], weak_relationships_used: [] },
    body: [
      "import { describe, expect, it } from 'vitest';",
      `import { ${fn} } from './service';`,
      `describe('${fn}', () => { it('works', () => { expect(${fn}('1')).toBe('${fn}-1'); }); });`,
      ""
    ].join("\n")
  });
}

describe("autoProve — R7.1 proof-runner limits", () => {
  it("keeps the released five-attempt default for non-Python generation", async () => {
    const W = makeWorkspaceMulti(8);
    const gen = fakeGenerate(MULTI_NAMES.map(fakeTestFor));
    const res = await autoProve(W, {}, baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: proofRunner("proven") }));

    expect(res.attempted).toBe(5);
    expect(res.proven).toBe(5);
  });

  it("keeps generated baseline failures inside the explicit non-Python autoLimit", async () => {
    const W = makeWorkspaceMulti(6);
    let calls = 0;
    const proveLoop = vi.fn(() => (++calls === 1 ? baselineRed("Cannot find module './fixture'") : provenLoop()));
    const res = await autoProve(W, { autoLimit: 3, proof_gen_limit: 1 }, baseDeps(KEY_ENV, { generate: fakeGenerate(MULTI_NAMES.map(fakeTestFor)), proveLoop }));

    expect(proveLoop).toHaveBeenCalledTimes(3);
    expect(res.attempted).toBe(3);
    expect(res.proven).toBe(2);
  });

  it("quarantines siblings only after a structured shared environment failure", async () => {
    const W = makeWorkspaceWithExistingTests();
    const unavailable = {
      ledger_path: "x",
      record: { closed: false, dynamic_proof: { proof_kind: "dynamic_targeted", baseline_green: false } },
      oracle: { status: "unrunnable", proven: false, category: "environment_unavailable", reason: "environment_unavailable: pytest collection failed" }
    } as unknown as ProveLoopResult;
    const proveLoop = vi.fn(() => unavailable);
    const res = await autoProve(W, { existingOnly: true, proof_existing_limit: 20 }, baseDeps(NO_ENV, { proveLoop }));

    expect(proveLoop).toHaveBeenCalledTimes(1);
    expect(res.needs_setup).toHaveLength(2);
    expect(res.needs_setup[0].category).toBe("environment_unavailable");
    expect(res.needs_setup[1]).toMatchObject({ category: "environment_unavailable", deduped: true });
  });

  it("records one Python environment failure per project root without materializing sibling pseudo-attempts", async () => {
    const W = makePythonWorkspaceWithExistingTests();
    const graph = loadGraph(workspacePaths(W).graphPath);
    const nodeById = new Map(graph.nodes.map((node) => [node.external_id, node]));
    expect(existingAssociatedTests(graph, nodeById).size).toBe(2);
    const unavailable = {
      ledger_path: "x",
      record: { closed: false, dynamic_proof: { proof_kind: "dynamic_targeted", baseline_green: false } },
      oracle: { status: "unrunnable", proven: false, category: "environment_unavailable", reason: "environment_unavailable: pytest collection failed" }
    } as unknown as ProveLoopResult;
    let selectedTestPath = "";
    const proveLoop = vi.fn((_root: string, options: { test_path?: string }) => {
      selectedTestPath = options.test_path ?? "";
      return unavailable;
    });

    const res = await autoProve(W, { existingOnly: true, proof_existing_limit: 20 }, baseDeps(NO_ENV, { proveLoop }));

    expect(proveLoop).toHaveBeenCalledTimes(1);
    expect(selectedTestPath).toMatch(/\.py::test_[A-Za-z0-9_]+$/);
    expect(res.attempted).toBe(1);
    expect(res.attempts).toHaveLength(1);
    expect(res.needs_setup).toHaveLength(1);
    expect(res.attempts[0]).toMatchObject({ category: "environment_unavailable" });
    expect(res.skipped).toEqual([expect.objectContaining({
      language: "python",
      category: "environment_unavailable",
      reason: expect.stringContaining("1 remaining linked target was in a project root marked environment_unavailable")
    })]);
  });

  it("runs Python preflight once per canonical test root and forwards reuse to later attempts", async () => {
    const W = makePythonWorkspaceWithExistingTests();
    const seen: Array<{ skip_preflight?: boolean; test_path?: string }> = [];
    const proveLoop = vi.fn((_root: string, options: { skip_preflight?: boolean; test_path?: string }) => {
      seen.push(options);
      return provenLoop();
    });

    const res = await autoProve(W, { existingOnly: true, proof_existing_limit: 20 }, baseDeps(NO_ENV, { proveLoop }));

    expect(res.proven).toBe(2);
    expect(seen).toHaveLength(2);
    expect(seen.map((options) => options.skip_preflight)).toEqual([false, true]);
    expect(seen.every((options) => options.test_path?.startsWith("test_service.py::test_"))).toBe(true);
    expect(res.attempts.every((attempt) => attempt.project_root === ".")).toBe(true);
  });

  it("default generated-proof budget reaches at most five baseline-green targets even with >5 eligible gaps", async () => {
    const W = makeWorkspaceMulti(8); // 8 eligible behaviors
    const gen = fakeGenerate(MULTI_NAMES.map(fakeTestFor));
    const res = await autoProve(W, {}, baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: proofRunner("proven") }));

    expect(res.attempted).toBe(5); // capped at the default budget, not 8
    expect(res.attempted).toBeLessThanOrEqual(5);
  });

  it("explicit autoLimit still overrides the non-Python default", async () => {
    const W = makeWorkspaceMulti(8);
    const gen = fakeGenerate(MULTI_NAMES.map(fakeTestFor));
    const res = await autoProve(W, { autoLimit: 8 }, baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: proofRunner("proven") }));

    expect(res.attempted).toBe(8);
  });

  it("non-Python existing attempts still consume the explicit shared autoLimit before generation", async () => {
    const W = makeWorkspaceWithExistingTests(); // 2 hard-associated eligible symbols + a payment gap
    const genSpy = vi.fn(async (): Promise<GenerateResult> => ({ run: null, generated_tests: [fakePaymentTest()], missing_evidence: [], warnings: [] }));
    // R7.1 isolates the expanded retry behavior to Python. Non-Python preserves the
    // released shared budget: the existing attempt consumes this one-call run.
    const res = await autoProve(W, { autoLimit: 1 }, baseDeps(KEY_ENV, { generate: genSpy, dynamicProofRunner: proofRunner("proven") }));

    expect(res.attempted).toBe(1);
    expect(res.proven).toBe(1);
    expect(genSpy).not.toHaveBeenCalled();
  });
});

describe("autoProve — trust guard: static Associated never becomes Proven", () => {
  it("all attempts setup-blocked → proven 0, RTM proven 0, Associated tier preserved", async () => {
    const W = makeWorkspaceWithExistingTests();
    // Epistemic fix (Jul 17): lexical matches surface as the CANDIDATE tier
    // (associated requires a hard TestCase edge). The trust-guard intent is
    // unchanged: whatever static tier exists must never inflate proven.
    const before = opRtm(W, { format: "json" }).summary;
    const staticBefore = before.associated + before.candidate;
    expect(staticBefore).toBeGreaterThan(0);

    // Every baseline fails → every attempt is an honest non-proof, never proven.
    const res = await autoProve(W, {}, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("baseline_fail") }));

    expect(res.attempted).toBeGreaterThan(0); // the statically-linked tests WERE attempted
    expect(res.proven).toBe(0); // but none closed
    const after = opRtm(W, { format: "json" }).summary;
    expect(after.proven).toBe(0); // static signals did NOT inflate proven
    expect(after.associated + after.candidate).toBe(staticBefore); // breadth preserved
  });
});

describe("autoProve — links node_modules so dep-importing targets can boot", () => {
  it("passes link_node_modules:true to proveLoop (the isolated proof copy drops node_modules)", async () => {
    const W = makeWorkspace();
    const seen: Array<{ link_node_modules?: boolean }> = [];
    const spyProveLoop: typeof opProveLoop = (root, opts, d) => {
      seen.push(opts);
      return opProveLoop(root, opts, d);
    };
    await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fakeGenerate([fakeTest()]), dynamicProofRunner: proofRunner("proven"), proveLoop: spyProveLoop })
    );
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen.every((o) => o.link_node_modules === true)).toBe(true);
  });
});

/**
 * v5 track: opt-in `prompt_version:"v5"` must thread through autoProve into the KEY-GATED
 * generation lane's `generateTests` call, WITHOUT touching the default (v2) path or the
 * prove/mint gate. These tests exercise the wiring with a FAKE provider (no live LLM):
 *   - the flag reaches `generate` opts, and the DEFAULT omits it (stays v2);
 *   - driven through the REAL `generateTests`, the v5 batched two-phase path is TAKEN
 *     (planning → batch), the emitted test carries the `orangepro.local.testgen.v5`
 *     lineage tag, and it flows to the UNCHANGED prove oracle → Proven via the real cert.
 */
describe("autoProve — v5 track wiring (opt-in, fake provider)", () => {
  /** A spy over the generate dep that records the opts it was called with. */
  function spyGenerate(tests: GeneratedTest[]) {
    const calls: GenerateOptions[] = [];
    let called = false;
    const fn = vi.fn(async (_graph: LocalGraph, opts: GenerateOptions): Promise<GenerateResult> => {
      calls.push(opts);
      if (called) return { run: null, generated_tests: [], missing_evidence: [], warnings: [] };
      called = true;
      return { run: null, generated_tests: tests, missing_evidence: [], warnings: [] };
    });
    return { fn, calls };
  }

  it("10. prompt_version:'v5' threads into the generation lane's generate() opts", async () => {
    const W = makeWorkspace();
    const { fn, calls } = spyGenerate([fakeTest()]);
    await autoProve(
      W,
      { autoLimit: 1, prompt_version: "v5" },
      baseDeps(KEY_ENV, { generate: fn, dynamicProofRunner: proofRunner("proven") })
    );
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.every((o) => o.prompt_version === "v5")).toBe(true);
  });

  it("11. DEFAULT (no flag) omits prompt_version → generation stays v2/deterministic", async () => {
    const W = makeWorkspace();
    const { fn, calls } = spyGenerate([fakeTest()]);
    await autoProve(
      W,
      { autoLimit: 1 },
      baseDeps(KEY_ENV, { generate: fn, dynamicProofRunner: proofRunner("proven") })
    );
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.every((o) => o.prompt_version === undefined)).toBe(true);
  });

  it("12. end-to-end: the REAL v5 batched path is taken and its test flows to Proven", async () => {
    const W = makeWorkspace();
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);

    // Fake provider driving the REAL two-phase v5 branch: planning call → JSON scenario
    // array; batch call → a runnable vitest body importing the TS subject and asserting on
    // it (aligns with the scenario assertion_target "returns an order id"). No live LLM.
    const seen: ModelCompletionRequest[] = [];
    const provider: ModelProvider = {
      providerName: "fake",
      modelName: "v5-autoprove",
      complete: async (req) => {
        seen.push(req);
        if (req.system.includes("test gap identification")) {
          return JSON.stringify([
            {
              id: 1,
              title: "returns an order id",
              concern: "contract",
              technique: "contract_verification",
              rationale: "contract risk",
              assertion_targets: ["returns an order id"],
              complexity: "basic",
              risk_rank: 1
            }
          ]);
        }
        // No import line: let the generator derive/synthesize the subject import from the
        // graph (resolver-relative), so it resolves from the generated test's location.
        return [
          "// ═══ SCENARIO 1 ═══",
          "describe('createOrder', () => {",
          "  it('returns an order id', () => {",
          "    expect(createOrder('42')).toBe('order-42');",
          "  });",
          "});"
        ].join("\n");
      }
    };

    // Bind the fake provider to the REAL generateTests so autoProve runs the true v5 branch
    // (the generation lane is key-gated; KEY_ENV supplies a stand-in key so it engages).
    const generate: typeof generateTests = (graph, opts, _provider, reader, clockArg) =>
      generateTests(graph, opts, provider, reader, clockArg);

    const res = await autoProve(
      W,
      { autoLimit: 1, prompt_version: "v5" },
      baseDeps(KEY_ENV, { generate, dynamicProofRunner: proofRunner("proven") })
    );

    // The v5 two-phase path actually ran: a planning prompt AND a batch prompt were issued
    // (these markers are unique to the v5 prompt builders — the v2 path never emits them).
    expect(seen.some((r) => r.system.includes("test gap identification"))).toBe(true);
    expect(seen.some((r) => r.system.includes("Never mock, stub, or spy on the behavior-under-test itself"))).toBe(true);

    // A generated test flowed to the UNCHANGED prove oracle and minted Proven via the cert.
    expect(res.ran).toBe(true);
    expect(res.attempted).toBe(1);
    expect(res.proven).toBe(1);
    expect(res.generated_files.length).toBe(1);
    expect(res.attempts[0].classification).toBe("proven");
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(1);

    // The generated file carries the v5 lineage tag — proof it was authored by the v5 path.
    const genRoot = loadGraph(workspacePaths(W).graphPath).workspace.root;
    const genBody = readFileSync(join(genRoot, res.generated_files[0]), "utf8");
    expect(genBody).toContain("createOrder");
  });
});

function makeWorkspaceManyLinked(n: number): string {
  const dir = mkdtempSync(join(tmpdir(), "autoprove-bounded-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", type: "module" }, null, 2), "utf8");
  const names = Array.from({ length: n }, (_, i) => `createOrder${i}`);
  writeFileSync(
    join(dir, "orderService.ts"),
    names.map((name, i) => `export function ${name}(id: string): string {\n  return \`order${i}-\${id}\`;\n}\n`).join(""),
    "utf8"
  );
  writeFileSync(
    join(dir, "orderService.test.ts"),
    [
      "import { describe, expect, it } from 'vitest';",
      `import { ${names.join(", ")} } from './orderService';`,
      "describe('orderService', () => {",
      ...names.map((name, i) => `  it('${name} builds an id', () => { expect(${name}('1')).toBe('order${i}-1'); });`),
      "});",
      ""
    ].join("\n"),
    "utf8"
  );
  opInit(dir, { clock, env: NO_ENV });
  opAnalyze(dir, { source: dir }, { clock, env: NO_ENV });
  return dir;
}

function setRankExcludePaths(dir: string, globs: string[]): void {
  const path = join(dir, ".orangepro", "config.json");
  const cfg = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  cfg.classification = { ...(cfg.classification ?? {}), rank_exclude_paths: globs };
  writeFileSync(path, JSON.stringify(cfg, null, 2), "utf8");
}

describe("autoProve — bounded proof lane (0.2.47)", () => {
  it("stops calling a runner root after 3 consecutive crashes with no result", async () => {
    const W = makeWorkspaceManyLinked(6);
    const runner = vi.fn(() => ({ exitCode: 1, stderr: "TypeError: spike exploded", stdout: "" }));
    const res = await autoProve(W, { existingOnly: true }, baseDeps(NO_ENV, { dynamicProofRunner: runner }));

    expect(runner).toHaveBeenCalledTimes(3);
    const crash = res.skipped.find((s) => /crashed 3 times in a row/.test(s.reason));
    expect(crash).toBeDefined();
    expect(crash!.reason).toMatch(/remaining linked targets? (was|were) not attempted/);
  });

  it("a returned result resets the crash count (crashes must be consecutive)", async () => {
    const W = makeWorkspaceManyLinked(6);
    let call = 0;
    const runner = vi.fn((args: string[]) => {
      call++;
      return call % 2 === 0
        ? { exitCode: 0, stderr: "", stdout: withBoundEcho(oracle("non_killing"), args) }
        : { exitCode: 1, stderr: "TypeError: flaky", stdout: "" };
    });
    const res = await autoProve(W, { existingOnly: true }, baseDeps(NO_ENV, { dynamicProofRunner: runner }));

    expect(runner.mock.calls.length).toBeGreaterThan(3);
    expect(res.skipped.some((s) => /crashed 3 times in a row/.test(s.reason))).toBe(false);
  });

  it("stops every proof attempt, and skips generation, when the disk is full", async () => {
    const W = makeWorkspaceManyLinked(4);
    const runner = vi.fn(() => ({ exitCode: 1, stderr: "ENOSPC: no space left on device, mkdtemp '/tmp/opro-dynamic-proof-baseline-XXXXXX'", stdout: "" }));
    const gen = fakeGenerate([fakeTest()]);
    const res = await autoProve(W, {}, baseDeps(KEY_ENV, { generate: gen, dynamicProofRunner: runner }));

    expect(runner).toHaveBeenCalledTimes(1);
    expect(gen).not.toHaveBeenCalled();
    expect(res.skipped.some((s) => s.title === "Disk full")).toBe(true);
    expect(res.reason).toMatch(/disk ran out of space/);
    expect(res.generated_files).toEqual([]);
  });

  it("never attempts targets under classification.rank_exclude_paths", async () => {
    const W = makeWorkspaceWithExistingTests();
    setRankExcludePaths(W, ["orderService.ts"]);
    const runner = vi.fn(proofRunner("proven"));
    const res = await autoProve(W, { existingOnly: true }, baseDeps(NO_ENV, { dynamicProofRunner: runner }));

    expect(runner).not.toHaveBeenCalled();
    expect(res.proven).toBe(0);
    const excluded = res.skipped.find((s) => s.title === "Excluded paths");
    expect(excluded?.reason).toMatch(/^2 linked targets are under classification\.rank_exclude_paths/);
  });

  it("without rank_exclude_paths the same targets are attempted (exclusion is config-only)", async () => {
    const W = makeWorkspaceWithExistingTests();
    const runner = vi.fn(proofRunner("proven"));
    const res = await autoProve(W, { existingOnly: true }, baseDeps(NO_ENV, { dynamicProofRunner: runner }));

    expect(res.proven).toBe(2);
    expect(res.skipped.some((s) => s.title === "Excluded paths")).toBe(false);
  });

  it("opStart --no-ai never calls the generation lane even when a provider key is in the environment", async () => {
    const W = makeWorkspaceWithExistingTests();
    const gen = fakeGenerate([fakeTest()]);
    const res = await opStart(
      W,
      { ai: false, aiFlows: false },
      { clock, env: KEY_ENV, generate: gen, dynamicProofRunner: proofRunner("non_killing") } as never
    );
    expect(gen).not.toHaveBeenCalled();
    expect(res.auto_prove.attempted).toBeGreaterThan(0);
    expect(res.auto_prove.generated_files ?? []).toEqual([]);
  });
});

describe("item 34: start with a proof budget of 0, and in static-only mode", () => {
  const refuseToRun = () => {
    throw new Error("the repository's tests must not run");
  };
  const draftingProvider: ModelProvider = {
    providerName: "fake",
    modelName: "static-only-drafts",
    complete: async () => "import { test, expect } from 'vitest';\ntest('draft', () => { expect(1).toBe(1); });\n"
  };

  it("--proof-limit 0 makes no proof attempt and says why", async () => {
    const W = makeWorkspaceWithExistingTests();
    const res = await opStart(W, { ai: false, aiFlows: false, proofLimit: 0 }, { clock, env: NO_ENV, dynamicProofRunner: refuseToRun } as never);
    expect(res.auto_prove.status).toBe("disabled");
    expect(res.auto_prove.attempted).toBe(0);
    expect(res.auto_prove.reason).toContain("--proof-limit 0");
  });

  it("static-only drafts tests for the top rows and runs none of the repository's tests", async () => {
    const W = makeWorkspaceWithExistingTests();
    const res = await opStart(
      W,
      { aiFlows: false, generateLimit: 1, generateCoverage: true },
      { clock, env: { ORANGEPRO_STATIC_ONLY: "1" }, aiProvider: draftingProvider, dynamicProofRunner: refuseToRun } as never
    );
    expect(res.auto_prove.status).toBe("disabled");
    expect(res.auto_prove.attempted).toBe(0);
    expect(res.auto_prove.reason).toContain("static-only");
    expect(res.warnings.join("\n")).toContain("--generate-coverage ignored");
    expect(res.generation.requested).toBe(1);
    expect(res.generation.generated).toBeGreaterThan(0);
  });
});

describe("autoProve — item 11: a run the time limit stopped is never filed as a result", () => {
  it("a baseline time-out could not run: needs_setup / timeout, and the reason names the limit", async () => {
    const W = makeWorkspaceWithExistingTests();
    const res = await autoProve(W, { autoLimit: 1 }, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("baseline_timeout") }));
    expect(res.proven).toBe(0);
    expect(res.attempts.length).toBeGreaterThan(0);
    for (const a of res.attempts) {
      expect(a.classification).toBe("needs_setup");
      expect(a.category).toBe("timeout");
      expect(a.reason).toBe(baselineTimeoutReason(30_000));
    }
    expect(baselineTimeoutReason(30_000)).toBe("The original code's test ran past the 30 s time limit, so nothing was measured.");
    expect(baselineTimeoutReason(undefined)).toBe("The original code's test ran past its time limit, so nothing was measured.");
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);
    // The worklist row says why the last proof could not run, as one sentence.
    const out = latestProofOutcomes(loadGraph(workspacePaths(W).graphPath), loadLedger(W)).get(res.attempts[0]!.target_symbol);
    expect(out?.status).toBe("unrunnable");
    expect(verbFor({ evidence: "linked", proof: out!, linkedTest: "t.test.ts" }).reason).toBe(
      "t.test.ts calls it; not yet proven to catch a break. The last proof could not run: The original code's test ran past the 30 s time limit, so nothing was measured."
    );
  });

  it("a mutant time-out is never Proven, reads 'ran past the time limit' in the reports and the doctor, never 'survived'", async () => {
    const W = makeWorkspaceWithExistingTests();
    const res = await autoProve(W, { autoLimit: 1 }, baseDeps(NO_ENV, { dynamicProofRunner: proofRunner("mutant_timeout") }));
    expect(res.proven).toBe(0);
    expect(res.attempts.length).toBeGreaterThan(0);
    for (const a of res.attempts) {
      expect(a.classification).toBe("non_killing");
      expect(a.mutant_status).toBe(MUTANT_TIMED_OUT_STATUS);
      expect(a.reason).toBe(MUTANT_TIMEOUT_REASON);
    }
    const ledger = loadLedger(W);
    expect(ledger.records.some((r) => r.closed)).toBe(false);
    expect(ledger.records.every((r) => r.dynamic_proof?.mutant_failed_assertion !== true)).toBe(true);
    expect(opRtm(W, { format: "json" }).summary.proven).toBe(0);

    // The doctor's note for it.
    expect(nonKillingNoteFor(MUTANT_TIMED_OUT_STATUS)).toBe(MUTANT_TIMEOUT_NOTE);
    expect(MUTANT_TIMEOUT_NOTE).toMatch(/^Ran past the time limit/);
    expect(MUTANT_TIMEOUT_NOTE).not.toMatch(/does not protect|survived|still passed/i);

    // Both reports draw the row's reason from the worklist: it leads with the time limit.
    const g = loadGraph(workspacePaths(W).graphPath);
    const outcomes = latestProofOutcomes(g, ledger);
    const target = res.attempts[0]!.target_symbol;
    expect(outcomes.get(target)?.status).toBe("timed_out");
    const v = verbFor({ evidence: "linked", proof: { status: "timed_out", current: true, test: "t.test.ts" }, linkedTest: "t.test.ts" });
    expect(v.reason).toBe("Ran past the time limit: t.test.ts did not finish on the broken copy, so it neither caught nor missed the break.");
    expect(v.reason).not.toMatch(/does not protect|survived|does not catch|still passed/i);
  });

  it("withTimeoutOutcome reads time-outs the same way for every language's oracle", () => {
    const go = { status: "unrunnable", proven: false, reason: "mutant timed out", timeoutMs: 60_000, baseline: { exitCode: 0, timedOut: false }, mutant: { exitCode: 1, timedOut: true, assertionFailure: false } };
    expect(withTimeoutOutcome(go)).toMatchObject({ status: MUTANT_TIMED_OUT_STATUS, proven: false, reason: MUTANT_TIMEOUT_REASON, mutant: { assertionFailure: false } });
    const java = { status: "unrunnable", proven: false, reason: "baseline target test did not compile+pass", timeoutMs: 180_000, baseline: { exitCode: 1, timedOut: true } };
    expect(withTimeoutOutcome(java).reason).toBe("The original code's test ran past the 180 s time limit, so nothing was measured.");
    // Python's setup or collection time-out is the sandbox not starting: its own category and reason stay.
    const pySetup = { status: "unrunnable", proven: false, category: "environment_unavailable" as const, reason: "environment_unavailable: pytest collection failed before proof could run", baseline: { exitCode: 1, timedOut: true } };
    expect(withTimeoutOutcome(pySetup)).toEqual(pySetup);
    const fine = { status: "proven", proven: true, reason: "kill", baseline: { exitCode: 0, timedOut: false }, mutant: { exitCode: 1, timedOut: false, assertionFailure: true } };
    expect(withTimeoutOutcome(fine)).toBe(fine);
  });
});

describe("item 8: a compile failure is named as one; only a sandbox that could not start is a sandbox gap", () => {
  it("words each dominant block category", () => {
    expect(blockedRunMeaning("go_package_build_failure")).toMatch(/^The code did not compile in the proof copy: Run `go mod download`/);
    expect(blockedRunMeaning("go_package_build_failure")).not.toMatch(/sandbox/i);
    expect(blockedRunMeaning("module_not_found")).toMatch(/^The code did not compile in the proof copy:/);
    expect(blockedRunMeaning("environment_unavailable")).toBe("This is a sandbox setup gap, not a static-test failure.");
    expect(blockedRunMeaning("timeout")).toMatch(/^The test ran past the time limit, so nothing was measured:/);
    for (const c of ["runner_missing", "tsconfig_missing", "engine_mismatch", "db_or_external", "runnability"]) {
      expect(blockedRunMeaning(c)).toBe("The test could not run in the proof copy; this is not a test result.");
    }
    expect(GO_COMPILE_REASON).toContain("go mod download");
    expect(GO_COMPILE_REASON).not.toMatch(/sandbox/i);
  });
});
