import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { dockerExecutor, WORK_OUT, WORK_REPO } from "./boundary.js";
import { applyAdditivePatch, gitAppliedBytes, parseAdditivePatch, parsesAs, readNewTest } from "./candidatePatch.js";
import {
  ASSERTION_RECORD_VERSION,
  CANDIDATE_VERDICT_VERSION,
  checkAssertionRecord,
  GENERATION_REQUEST_VERSION,
  MAX_CANDIDATE_ATTEMPTS,
  type AssertionRecord,
  type CandidateResult,
  type CandidateVerdict,
  type GenerationRequest
} from "./contracts/candidate.js";
import { EDIT_OPERATOR, replanFromRecord, type FaultRecord } from "./contracts/faultRecord.js";
import { newRunId, recordBytes, recordSha256, sha256Hex, verifyRunFolder, writeFileAtomic, writeRunManifest } from "./contracts/io.js";
import { checkOracle, type Oracle } from "./contracts/oracle.js";
import { FAULT_CLASSIFIER_VERSION, RUN_PROFILE_VERSION, type Classification, type ObservedTest, type RunProfile, type StageName, type StageObservation } from "./contracts/receipt.js";
import type { TargetRecord } from "./contracts/targetRecord.js";
import {
  containerProfile,
  createStageRunner,
  frameColumn,
  frameLocation,
  insideRepoPath,
  makeMountsFor,
  NOT_AN_ASSERTION_ERRORS,
  prepareFaultCopies,
  ProbeFaultRefusal,
  readFixture,
  realInside,
  REPORT_ENV,
  REPORT_TAMPERED,
  trackedStatus,
  treeHashes,
  type ProbeFaultDeps
} from "./faultProbe.js";
import { installedRunner, testArgv } from "./chainRunner.js";
import { BUILD_FAILED, BUILD_TIMEOUT, stageBuildOf } from "./faultProbe.js";
import { resolveTargetSymbol } from "./ledger.js";
import { assertProofSourceMatchesGraph, defaultDynamicProofRunner, ProofRefusalError, proofPreflight } from "./operations.js";
import { draftProviderFor, draftProviderLine, type DraftProvider } from "./draftProvider.js";
import { toWorkspaceRel } from "./reprove/paths.js";
import { ORANGEPRO_VERSION } from "./version.js";
import { checkBuild } from "./buildInfo.js";
import { loadGraph, workspacePaths } from "./workspace.js";

// Milestone A3: one new test for a fault the existing tests missed.
//   opro test-brief   reads a finished `probe-fault` run whose fault survived and writes what a
//                     coding agent needs to write the test (and nothing it should not rely on).
//   opro verify-test  takes the agent's test as a patch that only adds one it(…) call to one
//                     selected test file, and the assertion record naming the one line whose
//                     failure counts, frozen before any stage runs; then, on the same fault bytes,
//                     inside the same container: original PASS (twice), fault FAIL at that line
//                     (twice), whole suite on the fault fails only there, the fault with the
//                     original's text kept in a comment still FAILs there, restored PASS, the
//                     original with the fault's text kept in a comment PASS, whole suite PASS.

export const CANDIDATE_REFUSALS = [
  "fault_run_invalid",
  "no_gap",
  "brief_invalid",
  "assertion_invalid",
  "candidate_invalid",
  "fault_mismatch",
  "attempts_exhausted",
  "not_installed",
  "source_mismatch"
] as const;

// Which command is refusing: both share the fault-run checks.
let refusingCommand = "verify-test";
/** For commands built on these checks (export-tests): their refusals name themselves. */
export function setRefusingCommand(name: string): void {
  refusingCommand = name;
}
const refuse = (code: (typeof CANDIDATE_REFUSALS)[number] | string, detail: string): never => {
  throw new ProbeFaultRefusal(code, detail, refusingCommand);
};

/** Run `fn`; a refusal from a shared helper is re-raised under this command's name, with its own code. */
function asThisCommand<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ProbeFaultRefusal && !error.message.startsWith(`${refusingCommand} refused`)) refuse(error.code, error.message.replace(/^[a-z-]+ refused \([^)]*\): /, ""));
    if (error instanceof ProofRefusalError) refuse(error.code, error.message.replace(/^prove refused \([^)]*\): /, ""));
    throw error;
  }
}

const SOURCE_HINT = " If the checkout is not this folder, pass --source <checkout>.";

interface StageCounts {
  executed: number;
  passed: number;
  failed: number;
  pending: number;
}

export interface FaultRun {
  /** The fault itself, whatever run recorded it: target, operator, site and bytes, never the rationale. */
  faultKey: string;
  dir: string;
  manifestSha: string;
  runId: string;
  classification: Classification;
  record: TargetRecord;
  oracle: Oracle;
  faultRecord: FaultRecord;
  faultRecordSha: string;
  profile: RunProfile;
  diff: string;
  fixtureBytes: Buffer;
  counts: Record<string, StageCounts>;
  /** The ids the run saw on the original in its selected-test stage. */
  originalSelected: ObservedTest[];
}

const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));

/** A run folder named on the command line: a direct child of proof-runs, a real folder, not a link to somewhere else. */
export function runFolderOf(root: string, given: string, code: string): string {
  const runsDir = join(workspacePaths(root).dir, "proof-runs");
  const dir = resolve(root, given);
  const rel = relative(runsDir, dir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) refuse(code, `${given} is not a run folder under ${toWorkspaceRel(root, runsDir)}.`);
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory() || dirname(realpathSync(dir)) !== realpathSync(runsDir)) {
    refuse(code, `${given} is not a folder of ${toWorkspaceRel(root, runsDir)} (missing, or a link to somewhere else).`);
  }
  const check = verifyRunFolder(dir);
  if (!check.ok) return refuse(code, `${given}: ${check.message}`);
  if (check.manifest.run_id !== basename(dir)) refuse(code, `${given}: its MANIFEST.json names another run (${check.manifest.run_id}).`);
  return dir;
}

/** Item 50: prints the SHA-256 of one file, run inside the container on the stage's own mounts. */
const TARGET_HASH_SOURCE = "process.stdout.write(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(process.argv[1])).digest('hex'))";

/** A finished probe-fault run, read only after its manifest verifies, and only when its fault survived. */
export function loadFaultRun(root: string, fromRun: string): FaultRun {
  const dir = runFolderOf(root, fromRun, "fault_run_invalid");
  const check = verifyRunFolder(dir);
  if (!check.ok) return refuse("fault_run_invalid", `${fromRun}: ${check.message}`);
  const files = new Set(check.manifest.files.map((file) => file.path));
  for (const need of ["classification.json", "target-record.json", "oracle.json", "fault-record.json", "run-profile.json", "diagnostic-fault.patch", "fixture-manifest.json"]) {
    if (!files.has(need)) refuse("fault_run_invalid", `${fromRun} is not a probe-fault run: it has no ${need}.`);
  }
  // A whole-suite-only run names its two test stages after the suite.
  const originalStage = files.has("stages/original_selected.json") ? "original_selected" : "original_suite";
  if (!files.has(`stages/${originalStage}.json`)) refuse("fault_run_invalid", `${fromRun} is not a probe-fault run: it has no stages/original_selected.json.`);
  const classification = readJson(join(dir, "classification.json")) as Classification;
  if (classification.classification !== "survived_unverified") {
    refuse("no_gap", `the fault in ${fromRun} was not missed by the existing tests (${classification.classification}${classification.reason ? `, ${classification.reason}` : ""}): there is no gap for a new test to close.`);
  }
  if (classification.reason === "full_suite_failed_off_assertion") {
    refuse("no_gap", `in ${fromRun} another existing test failed on the fault when the whole suite ran (not at its own line), so a new test cannot be shown to be the one that catches it.`);
  }
  const unverifiable: Record<string, string> = {
    full_suite_red_on_original: "the whole suite did not pass on the original",
    full_suite_count_differs: "the whole suite's count on the original is not the fixture's baseline",
    full_suite_lacks_selected: "the whole suite did not run every selected test"
  };
  if (classification.reason && unverifiable[classification.reason]) {
    refuse("fault_run_invalid", `in ${fromRun} ${unverifiable[classification.reason]}, so the whole suite with a new test cannot be checked; fix the fixture or run probe-fault again.`);
  }
  const oracleCheck = checkOracle(readJson(join(dir, "oracle.json")));
  if (!oracleCheck.ok) refuse("fault_run_invalid", oracleCheck.message);
  const counts: Record<string, StageCounts> = {};
  for (const stage of ["original_selected", "fault_selected", "original_suite", "fault_suite", "original_full_suite", "fault_full_suite"]) {
    if (!files.has(`stages/${stage}.json`)) continue;
    const t = (readJson(join(dir, "stages", `${stage}.json`)) as StageObservation).tests;
    if (t) counts[stage] = { executed: t.executed, passed: t.passed, failed: t.failed, pending: t.pending };
  }
  const fault = readJson(join(dir, "fault-record.json")) as FaultRecord;
  // An approval supplied with a candidate was accepted for these exact bytes; any change since then stops here.
  const supplied = (readJson(join(dir, "run-profile.json")) as RunProfile).supplied_approval;
  if (supplied) {
    const witnessFile = join(dir, "inputs", "witness.cjs");
    const oracleNow = sha256Hex(readFileSync(join(dir, "oracle.json")));
    const witnessNow = existsSync(witnessFile) ? sha256Hex(readFileSync(witnessFile)) : "";
    if (oracleNow !== supplied.oracle_sha256 || witnessNow !== supplied.witness_sha256) {
      refuse("fault_run_invalid", `in ${fromRun} the expected behavior or its witness is not what was approved (sha256 differs from the approval recorded in the run profile).`);
    }
  }
  return {
    faultKey: faultKeyOf(fault),
    dir,
    manifestSha: sha256Hex(readFileSync(join(dir, "MANIFEST.json"))),
    runId: check.manifest.run_id,
    classification,
    record: readJson(join(dir, "target-record.json")) as TargetRecord,
    oracle: (oracleCheck as { oracle: Oracle }).oracle,
    faultRecord: readJson(join(dir, "fault-record.json")) as FaultRecord,
    faultRecordSha: sha256Hex(readFileSync(join(dir, "fault-record.json"))),
    profile: readJson(join(dir, "run-profile.json")) as RunProfile,
    diff: readFileSync(join(dir, "diagnostic-fault.patch"), "utf8"),
    fixtureBytes: readFileSync(join(dir, "fixture-manifest.json")),
    counts,
    originalSelected: (readJson(join(dir, "stages", `${originalStage}.json`)) as StageObservation).tests?.observed ?? []
  };
}

export function allowedPaths(fixtureBytes: Buffer): { patterns: string[]; never: string[] } {
  const manifest = JSON.parse(fixtureBytes.toString("utf8")) as { allowed_patch_paths?: { patterns?: unknown; never?: unknown } };
  const patterns = manifest.allowed_patch_paths?.patterns;
  const never = manifest.allowed_patch_paths?.never ?? [];
  if (!Array.isArray(patterns) || patterns.length === 0 || !patterns.every((p) => typeof p === "string") || !Array.isArray(never) || !never.every((p) => typeof p === "string")) {
    return refuse("fault_run_invalid", "the fixture manifest has no allowed_patch_paths.patterns: where a test may be added is not decided.");
  }
  return { patterns: patterns as string[], never: never as string[] };
}

/** `test/*.js` and `test/**` style patterns: `*` stays inside one folder, `**` crosses folders. */
export function globMatches(pattern: string, path: string): boolean {
  const re = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${re}$`).test(path);
}

/** The selected test files as the checkout holds them, each checked to be a regular file of the checkout with the fault run's bytes. */
export function selectedFiles(run: FaultRun, sourceRoot: string, addTo?: string | null): Array<{ path: string; sha256: string; bytes: Buffer }> {
  // A whole-suite-only fault run selected no test file: the caller names the one existing test file the new test is added to.
  if (run.profile.selected_tests.length === 0) {
    if (!addTo) return refuse("fault_run_invalid", "this fault run selected no test file (it ran the whole suite alone): name the existing test file the new test is added to with --add-to.");
    const allowed = allowedPaths(run.fixtureBytes);
    const abs = join(sourceRoot, addTo);
    const regular = insideRepoPath(addTo) && existsSync(abs) && lstatSync(abs).isFile() && realInside(sourceRoot, abs);
    if (!regular || !allowed.patterns.some((p) => globMatches(p, addTo)) || allowed.never.some((p) => globMatches(p, addTo))) {
      return refuse("fault_run_invalid", `${addTo} is not an existing test file the fixture allows a patch to touch.`);
    }
    if (!run.originalSelected.some((test) => test.file === addTo)) return refuse("fault_run_invalid", `${addTo} ran no test in the fault run's whole-suite run, so a test added to it would not be part of the suite.`);
    const bytes = readFileSync(abs);
    return [{ path: addTo, sha256: sha256Hex(bytes), bytes }];
  }
  if (addTo) return refuse("fault_run_invalid", "--add-to is only for a fault run that selected no test file; this one names its test files.");
  return run.profile.selected_tests.map((test) => {
    const abs = join(sourceRoot, test.path);
    const regular = insideRepoPath(test.path) && existsSync(abs) && lstatSync(abs).isFile() && realInside(sourceRoot, abs);
    const bytes = regular ? readFileSync(abs) : null;
    if (!bytes || sha256Hex(bytes) !== test.sha256) {
      refuse(
        "fault_run_invalid",
        `${test.path} is not in the checkout as the fault run selected it (missing, a link, or changed since; restore it with git checkout -- ${test.path}).${SOURCE_HINT}`
      );
    }
    return { path: test.path, sha256: test.sha256, bytes: bytes! };
  });
}

const RULES = (run: FaultRun, hosts: string[]): string[] => {
  const runner = run.profile.runner.name;
  const call = runner === "mocha" ? "it(…)" : "it(…) or test(…)";
  const control =
    runner === "mocha"
      ? ".only, .skip or .retries"
      : runner === "node:test"
        ? ".only, .skip or .todo, and never mock, an options argument, or a parameter on the test's function (no test context, subtests, mocks, spies or fake timers)"
        : `.only, .skip, .todo, .each, .for, .concurrent, .fails, .skipIf, .runIf, .retry or .repeats, and never ${runner === "vitest" ? "vi" : "jest"} (no mocks, spies or fake timers)`;
  return [
  `Write exactly one new test: one ${call} call, added to one of the selected test files. Do not change, move or remove any existing line: the patch only adds lines.`,
  `Write it as a call of its own, a statement beside its neighbours. A new row in a table of cases that an existing test loops over is not a new test, and verify-test refuses it.`,
  `Put everything the test needs inside that one ${call} call, next to the tests it belongs with (${hosts.join(", ")}), in the same style as its neighbours.`,
  "Go through the public entry point the oracle names, as the neighbouring tests do. Use only modules the file already loads.",
  "Assert the oracle's expected result. Never assert what the faulty code returns, and never read the code's own text: the fault is shown so you know what must be caught, not as an expected value.",
  `Change only what the test declares itself, and only direct members, one level and named in the code (local.name or local['name']), of a local it makes itself: an object or array literal, a function or class, Object.create(…), new Object() with no argument, or new of a built-in such as Error, Date, Map, Set, Array, URL or a typed array. Values from other calls (an app from express(), a handler's req or res) and anything from outside the test are read-only to it: never replace, stub or assign to ${run.record.identity.name}, anything it is defined on, or anything it uses. Never write, define or give an object the members stack, stackTraceLimit, prepareStackTrace, captureStackTrace or __proto__. Never use ${control}.`,
  "Do not use process, globalThis, global, module, exports, eval, Function, Reflect or Proxy; require other than require('…') of a module the file already loads; this inside a nested function; a with statement; or the members constructor, caller, callee, __proto__, __defineGetter__, __defineSetter__, __lookupGetter__, __lookupSetter__, captureStackTrace or prepareStackTrace. A test of the behavior does not need them, and verify-test refuses them.",
  "Keep the test plain: a title like its neighbours', no tool name and no generated-by comment in the code. Attribution goes in the assertion record.",
  "Write assertion-record.json from the template: the one assertion call inside the new test whose failure must catch the fault, the line its called name is on (put that call on a line of its own, without other statements), that line's text, what it checks, and the sha256 of your patch and of the file after it.",
  `The full title is the suite titles and the test's own, joined by single spaces, as ${runner === "mocha" ? "Mocha reports it" : "the stage's report names it"} (see full_title_example).`,
  "The record is frozen before any stage runs; a changed candidate needs a new record and counts as a new attempt, and a repair keeps the first attempt's declared assertion and condition.",
  "Leave the checkout unchanged: make the patch, then restore the file (for example git diff > candidate.patch, then git checkout -- <file>)."
  ];
};

/** The generation request for a fault run and a checkout. test-brief writes it; verify-test rebuilds it and requires the same bytes. */
function buildGenerationRequest(run: FaultRun, sourceRoot: string, addTo?: string | null): GenerationRequest {
  const neighbours = selectedFiles(run, sourceRoot, addTo).map((file) => ({ path: file.path, sha256: file.sha256, text: file.bytes.toString("utf8") }));
  const fault = run.faultRecord;
  const first = neighbours[0]!.path;
  return {
    version: GENERATION_REQUEST_VERSION,
    fault_run: { run_id: run.runId, manifest_sha256: run.manifestSha },
    target_record_sha256: run.profile.target_record_sha256,
    oracle_sha256: run.profile.oracle_sha256,
    fault_record_sha256: run.profile.fault_record_sha256,
    symbol_id: run.record.identity.symbol_id,
    oracle: run.oracle,
    fault: { operator: fault.operator.id, file: fault.file, line: fault.site.lines.start, original_text: fault.original_text, replacement_text: fault.replacement_text, diff: run.diff },
    old_tests: {
      classification: run.classification.classification,
      scope: run.classification.scope,
      statement: run.classification.statement,
      selected: run.profile.selected_tests,
      witness: { input: run.oracle.witness.input, original: run.classification.behavioral_difference.original, fault: run.classification.behavioral_difference.fault },
      counts: run.counts
    },
    full_title_example: run.originalSelected[0]?.full_title ?? null,
    neighbours,
    allowed_paths: allowedPaths(run.fixtureBytes),
    rules: RULES(run, neighbours.map((file) => file.path)),
    assertion_record_template: {
      version: ASSERTION_RECORD_VERSION,
      generation_request_sha256: "<sha256 of generation-request.json>",
      fault_record_sha256: run.profile.fault_record_sha256,
      candidate: { patch_sha256: "<sha256 of your patch>", files: [{ path: first, sha256_after: "<sha256 of the file after your patch>" }] },
      test: { file: first, full_title: "<the new test's full title: suite titles and its own, joined by single spaces>" },
      assertion: { file: first, line: 0, text: "<that line, as written>", condition: "<what it checks, from the oracle>" },
      failure_recognition: "first_frame_at_declared_line",
      generation: { by: "host_agent", agent: "<your name>", assisted: true, saw: ["this brief"], attempt: 1 }
    }
  };
}

function tagged<T extends object>(kind: "test_brief" | "verify_test", run: FaultRun, extra: T): T & { kind: string; fault_run: { run_id: string; manifest_sha256: string } } {
  return { kind, fault_run: { run_id: run.runId, manifest_sha256: run.manifestSha }, ...extra };
}

// ── opro test-brief ──────────────────────────────────────────────────────────────

export interface TestBriefResult {
  run_id: string;
  run_dir: string;
  brief: string;
  generation_request_sha256: string;
  /** Which provider opro draft-test would use for this brief, by its own rules (0.2.67). Not part of the brief's bytes. */
  draft_provider: DraftProvider;
}

/**
 * The checkout named by --source must be the one the graph was analyzed from (the check verify-test and prove make),
 * refused before any brief is written or any model is called (0.2.67, case G item 3).
 */
export function checkSourceMatchesGraph(root: string, sourceRoot: string): void {
  const graphPath = workspacePaths(root).graphPath;
  if (!existsSync(graphPath)) return; // verify-test refuses a missing graph itself, with its own message
  try {
    assertProofSourceMatchesGraph(sourceRoot, loadGraph(graphPath));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("prove source mismatch")) refuse("source_mismatch", `${error.message.replace(/^prove source mismatch: /, "").replace(/ Run OrangePro analyze\/prove against the same checkout before minting public Proven\.$/, "")}${SOURCE_HINT}`);
    throw error;
  }
}

export function opTestBrief(root: string, opts: { from_run: string; source?: string; add_to?: string }, deps: Pick<ProbeFaultDeps, "runId"> & { env?: NodeJS.ProcessEnv; provider?: string }): TestBriefResult {
  refusingCommand = "test-brief";
  const run = loadFaultRun(root, opts.from_run);
  const sourceRoot = resolve(opts.source ?? root);
  checkSourceMatchesGraph(root, sourceRoot);
  const request = buildGenerationRequest(run, sourceRoot, opts.add_to);
  const runId = (deps.runId ?? newRunId)();
  const runDir = join(workspacePaths(root).dir, "proof-runs", runId);
  if (existsSync(runDir)) throw new Error(`${runDir} already exists.`);
  mkdirSync(runDir, { recursive: true });
  writeFileAtomic(join(runDir, "fault-run.json"), recordBytes(tagged("test_brief", run, { source: opts.source ?? null, ...(opts.add_to ? { add_to: opts.add_to } : {}) })));
  writeFileAtomic(join(runDir, "brief", "generation-request.json"), recordBytes(request));
  writeFileAtomic(join(runDir, "brief", "brief.md"), briefMarkdown(request, toWorkspaceRel(root, run.dir), toWorkspaceRel(root, runDir), opts.source ?? null));
  writeRunManifest(runDir, runId, ORANGEPRO_VERSION);
  return { run_id: runId, run_dir: toWorkspaceRel(root, runDir), brief: toWorkspaceRel(root, join(runDir, "brief")), generation_request_sha256: recordSha256(request), draft_provider: draftProviderFor(deps.env ?? process.env, deps.provider) };
}

const countsLine = (name: string, c: StageCounts): string => `${name}: ${c.executed} ran, ${c.passed} passed, ${c.failed} failed, ${c.pending} skipped`;

function briefMarkdown(request: GenerationRequest, faultRunRel: string, briefRunRel: string, source: string | null): string {
  const o = request.oracle;
  const counts = request.old_tests.counts;
  const countWords: Record<string, string> = {
    original_selected: "Selected tests, original",
    fault_selected: "Selected tests, with the fault",
    original_suite: "Whole suite, original",
    fault_suite: "Whole suite, with the fault",
    original_full_suite: "Whole suite, original",
    fault_full_suite: "Whole suite, with the fault"
  };
  return [
    `# Write one test for a fault the existing tests missed`,
    "",
    `**Target:** \`${request.symbol_id}\`. **Fault run:** ${request.fault_run.run_id}.`,
    "",
    `**What happened:** ${request.old_tests.statement}`,
    "",
    ...Object.entries(counts).map(([name, c]) => `- ${countsLine(countWords[name] ?? name, c)}`),
    "",
    "## The expected behavior (approved oracle, the only source of the expected value)",
    "",
    `- **Behavior:** ${o.behavior}`,
    `- **Entry point:** ${o.entry_point}`,
    `- **Inputs:** ${o.inputs}`,
    `- **Expected:** ${o.expected}`,
    `- **Not covered:** ${o.excluded_inputs}`,
    `- **Witness (${o.witness.input}):** original ${JSON.stringify(request.old_tests.witness.original)}, with the fault ${JSON.stringify(request.old_tests.witness.fault)}`,
    "",
    "## The fault the test must catch (context only, never an expected value)",
    "",
    "```diff",
    request.fault.diff.trimEnd(),
    "```",
    "",
    "## Rules",
    "",
    ...request.rules.map((rule) => `- ${rule}`),
    "",
    "## Where the test goes",
    "",
    `One of the selected test files: ${request.old_tests.selected.map((test) => `\`${test.path}\``).join(", ")} (the fixture allows ${request.allowed_paths.patterns.join(", ")}; only these were selected). The files are in \`generation-request.json\` (\`neighbours\`), whole.`,
    "",
    request.full_title_example ? `A full title as the runner reports it: "${request.full_title_example}".` : "The full title is the suite titles and the test's own, joined by single spaces.",
    "",
    "## Hand back",
    "",
    "- `candidate.patch`: a unified diff, as `git diff` writes it, that only adds lines. Leave the checkout unchanged afterwards.",
    "- `assertion-record.json`: from `assertion_record_template` in `generation-request.json`.",
    "",
    `Then: \`opro verify-test --from-run ${faultRunRel} --brief ${briefRunRel} --candidate candidate.patch --assertion assertion-record.json${source ? ` --source ${source}` : ""}\``,
    ""
  ].join("\n");
}

// ── opro verify-test ─────────────────────────────────────────────────────────────

export interface VerifyTestOptions {
  from_run: string;
  /** The `test-brief` run folder. */
  brief: string;
  candidate_bytes: Buffer;
  assertion: unknown;
  source?: string;
}

export interface VerifyTestResult {
  run_id: string;
  run_dir: string;
  verdict: CandidateVerdict;
}

export interface EarlierAttempt {
  run_id: string;
  attempt: number;
  result: string;
  reason: string | null;
  text: string;
  condition: string;
}

/** The fault itself, whatever run recorded it: target, operator, site and bytes, never the rationale. */
export function faultKeyOf(fault: FaultRecord): string {
  return recordSha256({ symbol_id: fault.symbol_id, file: fault.file, file_sha256: fault.file_sha256, operator: fault.operator, site: fault.site.bytes, mutated_file_sha256: fault.mutated_file_sha256 });
}

/**
 * The candidates already run on this fault: finished verify-test runs, in any fault run of the same
 * fault (the same target, operator, site and bytes, whatever the rationale), in which the new test's
 * file ran. A run blocked before any test ran is not an attempt.
 */
export function earlierAttempts(runsDir: string, faultKey: string): EarlierAttempt[] {
  const found: EarlierAttempt[] = [];
  for (const name of readdirSync(runsDir).sort()) {
    const dir = join(runsDir, name);
    try {
      if (!lstatSync(dir).isDirectory() || !existsSync(join(dir, "MANIFEST.json"))) continue;
      const tag = readJson(join(dir, "fault-run.json")) as { kind?: string; fault_key?: string; fault_run?: { run_id?: string } };
      if (tag.kind !== "verify_test") continue;
      // A verify run made before fault_key was recorded is keyed from its own fault run.
      const faultRunId = tag.fault_run?.run_id;
      const key = tag.fault_key ?? (faultRunId && basename(faultRunId) === faultRunId ? faultKeyOf(readJson(join(runsDir, faultRunId, "fault-record.json")) as FaultRecord) : null);
      if (key !== faultKey) continue;
      const verdict = readJson(join(dir, "classification.json")) as CandidateVerdict;
      if ((verdict.observed?.candidate_original?.executed ?? 0) === 0) continue;
      const record = readJson(join(dir, "assertion-record.json")) as AssertionRecord;
      found.push({ run_id: verdict.run_id, attempt: record.generation.attempt, result: verdict.result, reason: verdict.reason, text: record.assertion.text, condition: record.assertion.condition });
    } catch {
      continue;
    }
  }
  return found.sort((a, b) => a.attempt - b.attempt || a.run_id.localeCompare(b.run_id));
}

/**
 * The two text controls. Each keeps one version's behavior and puts the other version's code beside
 * it, before and after, as live code that never runs: `(0 ? other : 1 ? kept : other)`. A test of the
 * behavior gives the same result as without the control; a test that follows the code's text (with
 * or without comments, by first, last or nearest occurrence) does not. Null when the operator has no
 * control, or when a control does not parse exactly as its kept version with the site replaced by the
 * conditional: without semicolons a leading `(` can join the line before and change the behavior.
 */
export function textControls(path: string, original: Buffer, fault: Buffer, plan: { operator: string; site: { bytes: { start: number; end: number } }; replacement_text: string }): { originalText: Buffer; faultText: Buffer } | null {
  const { start, end } = plan.site.bytes;
  const cond = (other: string, kept: string): Buffer => Buffer.from(`(0 ? ${other} : 1 ? ${kept} : ${other})`, "utf8");
  let originalText: Buffer;
  let faultText: Buffer;
  // Where the kept versions' site ends, and how long each conditional is, for the shape check.
  let originalSiteEnd: number;
  let faultSiteEnd: number;
  if (plan.operator === "rounding_floor_ceil") {
    const o = original.subarray(start, end).toString("utf8");
    const r = plan.replacement_text;
    const faultEnd = start + Buffer.byteLength(r, "utf8");
    originalText = Buffer.concat([original.subarray(0, start), cond(r, o), original.subarray(end)]);
    faultText = Buffer.concat([fault.subarray(0, start), cond(o, r), fault.subarray(faultEnd)]);
    originalSiteEnd = end;
    faultSiteEnd = faultEnd;
  } else if (plan.operator === "negation_removal") {
    // The operand of the removed `!`, read on the original's syntax tree.
    const text = original.toString("utf8");
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const charStart = original.subarray(0, start).toString("utf8").length;
    let operand: ts.Expression | null = null;
    const visit = (node: ts.Node): void => {
      if (!operand && ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken && node.getStart(source) === charStart) operand = node.operand;
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (!operand) return null;
    const x = (operand as ts.Expression).getText(source);
    const opEnd = Buffer.byteLength(text.slice(0, (operand as ts.Expression).end), "utf8");
    const faultOpEnd = opEnd - (end - start);
    originalText = Buffer.concat([original.subarray(0, start), cond(x, `!${x}`), original.subarray(opEnd)]);
    faultText = Buffer.concat([fault.subarray(0, start), cond(`!${x}`, x), fault.subarray(faultOpEnd)]);
    originalSiteEnd = opEnd;
    faultSiteEnd = faultOpEnd;
  } else if (plan.operator === EDIT_OPERATOR.id) {
    return editControls(path, original, fault, start, end);
  } else {
    return null;
  }
  if (!parsesAs(path, originalText.toString("utf8")) || !parsesAs(path, faultText.toString("utf8"))) return null;
  const originalCond = originalText.length - original.length + (originalSiteEnd - start);
  const faultCond = faultText.length - fault.length + (faultSiteEnd - start);
  if (!sameShape(path, original, start, originalSiteEnd, originalText, start + originalCond)) return null;
  if (!sameShape(path, fault, start, faultSiteEnd, faultText, start + faultCond)) return null;
  return { originalText, faultText };
}

/**
 * The text controls of a fault given as its own edit. The site is the smallest expression that holds
 * the whole edit and can stand inside a conditional without changing what the kept version does; each
 * enclosing expression inside the function is tried in turn. Both versions are written in parentheses.
 * Null when no expression qualifies.
 */
function editControls(path: string, original: Buffer, fault: Buffer, start: number, end: number): { originalText: Buffer; faultText: Buffer } | null {
  const text = original.toString("utf8");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const charStart = original.subarray(0, start).toString("utf8").length;
  const charEnd = original.subarray(0, end).toString("utf8").length;
  const delta = fault.length - original.length;
  // Innermost first: every node that holds the whole edit.
  const holders: ts.Node[] = [];
  const descend = (node: ts.Node): void => {
    ts.forEachChild(node, (child) => {
      if (child.getStart(source) <= charStart && charEnd <= child.end) {
        holders.unshift(child);
        descend(child);
      }
    });
  };
  descend(source);
  const byte = (charIndex: number): number => Buffer.byteLength(text.slice(0, charIndex), "utf8");
  const cond = (other: string, kept: string): Buffer => Buffer.from(`(0 ? (${other}) : 1 ? (${kept}) : (${other}))`, "utf8");
  for (const node of holders) {
    // Expressions only: the search ends at the statement that holds the edit.
    if (ts.isBlock(node) || (node.kind >= ts.SyntaxKind.FirstStatement && node.kind <= ts.SyntaxKind.LastStatement)) break;
    if (!standsInConditional(node)) continue;
    const from = byte(node.getStart(source));
    const to = byte(node.end);
    const faultTo = to + delta;
    if (faultTo < from) continue;
    const o = original.subarray(from, to).toString("utf8");
    const r = fault.subarray(from, faultTo).toString("utf8");
    const originalText = Buffer.concat([original.subarray(0, from), cond(r, o), original.subarray(to)]);
    const faultText = Buffer.concat([fault.subarray(0, from), cond(o, r), fault.subarray(faultTo)]);
    if (!parsesAs(path, originalText.toString("utf8")) || !parsesAs(path, faultText.toString("utf8"))) continue;
    if (!sameShape(path, original, from, to, originalText, from + (originalText.length - original.length) + (to - from))) continue;
    if (!sameShape(path, fault, from, faultTo, faultText, from + (faultText.length - fault.length) + (faultTo - from))) continue;
    return { originalText, faultText };
  }
  return null;
}

/** The variable that names the marker file in a `reach_marked` stage. */
export const REACH_MARK_ENV = "OPRO_REACH_MARK";
// Written so that it can never throw where there is no marker to write: without a process object,
// or on a Node that has no getBuiltinModule, it does nothing.
const REACH_MARK = `globalThis.process?.getBuiltinModule?.("node:fs")?.writeFileSync?.(globalThis.process.env.${REACH_MARK_ENV}, "")`;

/**
 * The original file with the smallest expression that holds [start, end) wrapped so that running it
 * writes an empty marker file first: `((marker), (expression))`. The same places the text control may
 * wrap, and the same shape check: apart from the wrap, the file parses exactly as before. Null when no
 * such expression exists, so reach stays unknown.
 */
export function reachMarkedBytes(path: string, original: Buffer, start: number, end: number): Buffer | null {
  const text = original.toString("utf8");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const charStart = original.subarray(0, start).toString("utf8").length;
  const charEnd = original.subarray(0, end).toString("utf8").length;
  const holders: ts.Node[] = [];
  const descend = (node: ts.Node): void => {
    ts.forEachChild(node, (child) => {
      if (child.getStart(source) <= charStart && charEnd <= child.end) {
        holders.unshift(child);
        descend(child);
      }
    });
  };
  descend(source);
  const byte = (charIndex: number): number => Buffer.byteLength(text.slice(0, charIndex), "utf8");
  for (const node of holders) {
    if (ts.isBlock(node) || (node.kind >= ts.SyntaxKind.FirstStatement && node.kind <= ts.SyntaxKind.LastStatement)) break;
    if (!standsInConditional(node)) continue;
    const from = byte(node.getStart(source));
    const to = byte(node.end);
    const wrapped = Buffer.from(`((${REACH_MARK}), (${original.subarray(from, to).toString("utf8")}))`, "utf8");
    const marked = Buffer.concat([original.subarray(0, from), wrapped, original.subarray(to)]);
    if (!parsesAs(path, marked.toString("utf8"))) continue;
    if (!sameShape(path, original, from, to, marked, from + wrapped.length)) continue;
    return marked;
  }
  return null;
}

/**
 * Whether putting this node inside `(… ? … : …)` keeps what it does. Not when it is written to, deleted,
 * or called as a method (the call would lose its `this`), and not in the middle of an optional chain.
 * Places where a conditional cannot be written at all fail the parse and shape checks instead.
 */
function standsInConditional(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return false;
  if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)) return false;
  if (ts.isDeleteExpression(parent) || ts.isTypeOfExpression(parent)) return false;
  if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === node) return false;
  if ((ts.isCallExpression(parent) || ts.isTaggedTemplateExpression(parent)) && (ts.isCallExpression(parent) ? parent.expression : parent.tag) === node && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || node.kind === ts.SyntaxKind.SuperKeyword)) return false;
  if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) || ts.isCallExpression(parent) || ts.isNonNullExpression(parent)) && parent.expression === node && (parent.flags & ts.NodeFlags.OptionalChain) !== 0) return false;
  return true;
}

/**
 * Whether `control` parses exactly as `kept`, apart from the site: the node spanning the site in `kept`
 * and the node spanning the conditional in `control` are each one marker, and every other node, name and
 * literal is the same, in the same order. The same comparison planFault makes for the fault.
 */
function sameShape(path: string, kept: Buffer, siteStart: number, keptSiteEnd: number, control: Buffer, controlSiteEnd: number): boolean {
  const shape = (bytes: Buffer, from: number, to: number): string[] | null => {
    const text = bytes.toString("utf8");
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const s = bytes.subarray(0, from).toString("utf8").length;
    const e = bytes.subarray(0, to).toString("utf8").length;
    const out: string[] = [];
    let found = false;
    const visit = (node: ts.Node): void => {
      if (!found && !ts.isSourceFile(node) && node.getStart(sf) === s && node.end === e) {
        out.push("site");
        found = true;
        return;
      }
      const raw = ts.isSourceFile(node) ? undefined : (node as { text?: unknown }).text;
      out.push(`${node.kind}:${typeof raw === "string" ? raw : ""}`);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found ? out : null;
  };
  const a = shape(kept, siteStart, keptSiteEnd);
  const b = shape(control, siteStart, controlSiteEnd);
  return a !== null && b !== null && a.length === b.length && a.every((entry, i) => entry === b[i]);
}

const LIMITS = [
  "The new test runs in the same process as the runner's reporter, so the report channel is not unforgeable from inside it. What holds: before any stage runs, verify-test refuses a test that writes to anything it did not make, built-ins and their prototypes included (the checks on the test's code, candidatePatch.ts); and the reporter takes what it uses when it loads, before any test file, and signs its one report with a key only it was given, so a report printed or written by anything else makes the result inconclusive. A test that reaches Mocha's own objects, the reporter or a built-in through a route those checks do not refuse is not excluded. Review the patch before it is delivered.",
  "The text controls catch common ways a test can follow the code's text instead of its behavior, not every way; a test written to get past them, or to replace a built-in through an alias, is not excluded.",
  "Whether the declared assertion checks the oracle's expected value is not checked by the tool; it rests on review of the test."
];

/** The first limit, for a `node --test` run: there the test and the reporter are in two processes, and the gap is the channel between them. */
const NODE_TEST_LIMIT =
  "Under node:test each test file runs in a process of its own and the reporter in another, which signs its one report with a key only it was given; a report printed by a test never reaches the output, and the key is not in a test's input, environment or arguments. Two things are not closed: a test file's process tells the runner its own results over a channel that is not signed, and it runs as the same user as the reporter, so code written for the purpose can read the reporter's memory through /proc. What holds: before any stage runs, verify-test refuses a test that uses process, a module the file did not already load, the runner's test context or mocks, or that writes to anything it did not make (the checks on the test's code, candidatePatch.ts). A test that does either through a module its file already loads (fs, for example) is not excluded. Review the patch before it is delivered.";

const limitsFor = (runner: string): string[] => (runner === "node:test" ? [NODE_TEST_LIMIT, ...LIMITS.slice(1)] : LIMITS);

export interface CheckedBrief {
  briefDir: string;
  briefCheck: ReturnType<typeof verifyRunFolder>;
  requestBytes: Buffer;
  briefMdBytes: Buffer;
  requestSha: string;
  /** The test file the brief named for the new test, when the fault run selected none. */
  addTo: string | null;
}

/** A test-brief run for this fault run: its manifest verifies, and its two files are the bytes test-brief writes for this fault run and checkout. */
export function checkBrief(root: string, run: FaultRun, brief: string, sourceRoot: string): CheckedBrief {
  const briefDir = runFolderOf(root, brief, "brief_invalid");
  const briefCheck = verifyRunFolder(briefDir);
  if (!briefCheck.ok) return refuse("brief_invalid", `${brief}: ${briefCheck.message}`);
  const requestPath = join(briefDir, "brief", "generation-request.json");
  const briefTagPath = join(briefDir, "fault-run.json");
  if (!existsSync(requestPath) || !existsSync(briefTagPath)) refuse("brief_invalid", `${brief} is not a test-brief run.`);
  const briefTag = readJson(briefTagPath) as { kind?: string; fault_run?: { manifest_sha256?: string }; source?: string | null; add_to?: string };
  const addTo = typeof briefTag.add_to === "string" ? briefTag.add_to : null;
  if (briefTag.kind !== "test_brief" || briefTag.fault_run?.manifest_sha256 !== run.manifestSha) refuse("brief_invalid", "the brief was written for another fault run.");
  const requestBytes = readFileSync(requestPath);
  const rebuilt = buildGenerationRequest(run, sourceRoot, addTo);
  const briefMdBytes = existsSync(join(briefDir, "brief", "brief.md")) ? readFileSync(join(briefDir, "brief", "brief.md")) : Buffer.alloc(0);
  const briefMdRebuilt = Buffer.from(briefMarkdown(rebuilt, toWorkspaceRel(root, run.dir), toWorkspaceRel(root, briefDir), briefTag.source ?? null), "utf8");
  if (!requestBytes.equals(recordBytes(rebuilt)) || !briefMdBytes.equals(briefMdRebuilt)) {
    refuse("brief_invalid", "the brief is not the one test-brief writes for this fault run and this checkout (edited, or written by another version).");
  }
  return { briefDir, briefCheck, requestBytes, briefMdBytes, requestSha: sha256Hex(requestBytes), addTo };
}

export function opVerifyTest(root: string, opts: VerifyTestOptions, deps: ProbeFaultDeps): VerifyTestResult {
  refusingCommand = "verify-test";
  // ── everything that can be checked before a copy exists ──
  const run = loadFaultRun(root, opts.from_run);
  const sourceRoot = resolve(opts.source ?? root);
  const { briefDir, briefCheck, requestBytes, briefMdBytes, requestSha, addTo } = checkBrief(root, run, opts.brief, sourceRoot);

  const recordCheck = checkAssertionRecord(opts.assertion);
  if (!recordCheck.ok) return refuse("assertion_invalid", recordCheck.message);
  const assertion: AssertionRecord = recordCheck.record;
  if (assertion.generation_request_sha256 !== requestSha) refuse("assertion_invalid", "the assertion record names another brief.");
  if (assertion.fault_record_sha256 !== run.profile.fault_record_sha256) refuse("assertion_invalid", "the assertion record names another fault.");
  if (assertion.candidate.patch_sha256 !== sha256Hex(opts.candidate_bytes)) refuse("assertion_invalid", "the assertion record's patch sha256 is not this candidate's.");

  // Attempts are counted per fault, over every fault run of it, from the runs in which a candidate actually ran.
  const runsDir = join(workspacePaths(root).dir, "proof-runs");
  const earlier = earlierAttempts(runsDir, run.faultKey);
  if (earlier.length >= MAX_CANDIDATE_ATTEMPTS) {
    refuse("attempts_exhausted", `${earlier.length} candidates already ran on this fault (counting every probe-fault run of it); the limit is ${MAX_CANDIDATE_ATTEMPTS}.`);
  }
  if (assertion.generation.attempt !== earlier.length + 1) refuse("assertion_invalid", `this is attempt ${earlier.length + 1} for this fault; the record says ${assertion.generation.attempt}.`);
  const norm = (text: string): string => text.trim().replace(/\s+/g, " ");
  if (earlier.length > 0 && (norm(earlier[0]!.text) !== norm(assertion.assertion.text) || norm(earlier[0]!.condition) !== norm(assertion.assertion.condition))) {
    refuse("assertion_invalid", `a repair keeps attempt 1's declared assertion and condition (${JSON.stringify(earlier[0]!.text.trim())}, ${JSON.stringify(earlier[0]!.condition)}); only the lines around it may change.`);
  }

  // The candidate: read once, applied by OrangePro itself, and read again on the syntax tree.
  const patch = parseAdditivePatch(opts.candidate_bytes);
  const allowed = allowedPaths(run.fixtureBytes);
  if (!allowed.patterns.some((p) => globMatches(p, patch.path)) || allowed.never.some((p) => globMatches(p, patch.path))) {
    refuse("candidate_invalid", `${patch.path} is not a test file the fixture allows a patch to touch.`);
  }
  const selected = selectedFiles(run, sourceRoot, addTo);
  const target = selected.find((file) => file.path === patch.path);
  if (!target) refuse("candidate_invalid", `${patch.path} is not one of the test files the fault run selected; the new test goes beside them.`);
  const applied = applyAdditivePatch(target!.bytes, patch);
  const afterSha = sha256Hex(applied.bytes);
  const byGit = gitAppliedBytes(applied.path, target!.bytes, opts.candidate_bytes);
  if (!byGit || !byGit.equals(applied.bytes)) {
    refuse("candidate_invalid", `git applies this patch ${byGit ? "differently" : "not at all"}, so it would not deliver the bytes that are verified; make it with git diff against the commit's ${applied.path}.`);
  }
  const newTest = readNewTest({ path: applied.path, patched: applied.bytes, original: target!.bytes, added: applied.added, runner: run.profile.runner.name });
  const declaredFiles = assertion.candidate.files;
  if (declaredFiles.length !== 1 || declaredFiles[0]!.path !== applied.path || declaredFiles[0]!.sha256_after !== afterSha) {
    refuse("assertion_invalid", `the assertion record's files are not the one file as this patch leaves it (${applied.path}, sha256 ${afterSha}).`);
  }
  if (assertion.test.file !== applied.path) refuse("assertion_invalid", `the new test's file ${assertion.test.file} is not the file the patch changes.`);
  const declaredLine = assertion.assertion.line;
  const declaredColumns = [...(newTest.assertionPositions.get(declaredLine) ?? [])];
  if (declaredLine < newTest.start || declaredLine > newTest.end || declaredColumns.length === 0) {
    refuse("assertion_invalid", `line ${declaredLine} is not where an assertion call inside the new test (lines ${newTest.start}–${newTest.end}) names its check.`);
  }
  const patchedLines = applied.bytes.toString("utf8").split("\n");
  if (norm(patchedLines[declaredLine - 1]!.replace(/\r$/, "")) !== norm(assertion.assertion.text)) refuse("assertion_invalid", `line ${declaredLine} does not read as the record says.`);
  if (newTest.fullTitle !== null && newTest.fullTitle !== assertion.test.full_title) {
    refuse("assertion_invalid", `the new test's full title is "${newTest.fullTitle}" (suite titles and its own, joined by single spaces); the record says "${assertion.test.full_title}".`);
  }

  // ── the target and the same fault, on the checkout as the fault run saw it ──
  const targetFile = join(sourceRoot, run.record.identity.file);
  if (!existsSync(targetFile) || sha256Hex(readFileSync(targetFile)) !== run.faultRecord.file_sha256) {
    refuse("fault_mismatch", `the checkout's ${run.record.identity.file} is not as the fault run ${run.runId} had it; restore it, or run probe-fault again.${SOURCE_HINT}`);
  }
  const paths = workspacePaths(root);
  const { symbolTarget, tsjs } = asThisCommand(() => {
    const graph = loadGraph(paths.graphPath);
    const symbol = resolveTargetSymbol(graph, run.record.identity.symbol_id);
    if (!symbol) refuse("fault_mismatch", `the graph has no symbol ${run.record.identity.symbol_id}; run opro analyze.`);
    return proofPreflight(root, { target_record: run.record, source: opts.source }, graph, symbol!, "typescript");
  });
  const bound = tsjs?.bound;
  if (!tsjs || !bound) return refuse("fault_mismatch", `${run.record.identity.symbol_id} is not changed by its exact position any more.`);
  const fileBytes = readFileSync(tsjs.targetAbs);
  const replanned = replanFromRecord(fileBytes, bound.target, run.record.identity.file, run.faultRecord);
  if (!replanned.ok || replanned.plan.mutated_file_sha256 !== run.faultRecord.mutated_file_sha256 || sha256Hex(Buffer.from(replanned.plan.diff, "utf8")) !== run.faultRecord.diff.sha256) {
    return refuse("fault_mismatch", "the fault planned now is not the fault the run recorded (bytes or diff differ).");
  }
  const plan = replanned.plan;
  const originalSha = run.faultRecord.file_sha256;
  const controls = textControls(run.record.identity.file, fileBytes, plan.mutated, plan);
  if (!controls) refuse("fault_mismatch", `no text control can be made for the ${plan.operator} fault in ${run.record.identity.file}, so a test that follows the code's text could not be told apart.`);
  const fixture = asThisCommand(() => readFixture(run.fixtureBytes));
  if (fixture.baselinePassing === null) refuse("fault_run_invalid", "the fixture records no baseline count, so the whole suite with the new test cannot be checked.");
  const nodeModules = join(sourceRoot, "node_modules");
  const installed = existsSync(nodeModules) && lstatSync(nodeModules).isDirectory() && realInside(sourceRoot, nodeModules) ? installedRunner(sourceRoot, fixture.runner, fixture.node) : { problem: `${sourceRoot} has no node_modules folder of its own: install the fixture first (inside the boundary).` };
  if ("problem" in installed) refuse("not_installed", installed.problem);
  const runnerVersion = "version" in installed ? installed.version : "unknown";
  const statusBefore = trackedStatus(sourceRoot);

  // ── the run folder: the brief, the candidate and its assertion record are frozen here, before any copy runs ──
  const runId = (deps.runId ?? newRunId)();
  const runDir = join(paths.dir, "proof-runs", runId);
  if (existsSync(runDir)) throw new Error(`${runDir} already exists.`);
  mkdirSync(runDir, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), "opro-verify-test-"));
  const stages: Partial<Record<StageName, StageObservation>> = {};
  const stageRefs: Classification["stages"] = [];
  let copyWriteFailed: "fault_text" | "restore" | "original_text" | null = null;
  try {
    writeFileAtomic(
      join(runDir, "fault-run.json"),
      recordBytes(
        tagged("verify_test", run, {
          fault_key: run.faultKey,
          fault_record_sha256: run.faultRecordSha,
          target_record_sha256: run.profile.target_record_sha256,
          brief_run: { run_id: briefCheck.ok ? briefCheck.manifest.run_id : null, manifest_sha256: sha256Hex(readFileSync(join(briefDir, "MANIFEST.json"))) },
          generation_request_sha256: requestSha,
          ...(addTo ? { host_test: { path: selected[0]!.path, sha256: selected[0]!.sha256 } } : {})
        })
      )
    );
    writeFileAtomic(join(runDir, "generation-request.json"), requestBytes);
    writeFileAtomic(join(runDir, "brief.md"), briefMdBytes);
    writeFileAtomic(join(runDir, "candidate.patch"), opts.candidate_bytes);
    writeFileAtomic(join(runDir, "assertion-record.json"), recordBytes(assertion));
    const assertionSha = recordSha256(assertion);
    const fileArgv = testArgv(fixture.runner, [applied.path], runnerVersion);
    const fullArgv = testArgv(fixture.runner, null, runnerVersion);
    const deadlineMs = Math.min(deps.stageDeadlineMs ?? 300_000, fixture.shape.deadlineSeconds * 1000);
    const reportEnv = REPORT_ENV;
    const build = asThisCommand(() => stageBuildOf(fixture, sourceRoot, deadlineMs));

    const copyRoots = asThisCommand(() =>
      prepareFaultCopies({
        runner: deps.dynamicProofRunner ?? defaultDynamicProofRunner,
        sourceRoot,
        targetRel: symbolTarget.file,
        method: symbolTarget.method,
        targetAbs: tsjs.targetAbs,
        bound,
        plan,
        tmp,
        mustHold: selected.map((file) => ({ path: file.path, sha256: file.sha256 }))
      })
    );
    // The patched test file goes into both copies as OrangePro built it; each copy then differs from before in that file only.
    for (const copy of [copyRoots.original, copyRoots.mutant]) {
      const before = treeHashes(copy, new Set());
      writeFileSync(join(copy, applied.path), applied.bytes);
      const after = treeHashes(copy, new Set());
      const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
      if (changed.length !== 1 || changed[0] !== applied.path || after.get(applied.path) !== afterSha) refuse("candidate_invalid", `a copy is not as the patch leaves it (${changed.join(", ") || "nothing changed"}).`);
    }
    const mountsFor = makeMountsFor(copyRoots, realpathSync(nodeModules), null, fixture.runner);
    const profile: RunProfile = {
      version: RUN_PROFILE_VERSION,
      run_id: runId,
      tool: { name: "@orangepro/orangepro-mcp", version: ORANGEPRO_VERSION, build_sha256: checkBuild().build_sha256 },
      fixture_manifest_sha256: sha256Hex(run.fixtureBytes),
      source_pr: fixture.prNumber,
      merged_commit: run.record.identity.merged_commit,
      target_record_sha256: run.profile.target_record_sha256,
      oracle_sha256: run.profile.oracle_sha256,
      fault_record_sha256: run.profile.fault_record_sha256,
      witness_sha256: run.profile.witness_sha256,
      selected_tests: [{ path: applied.path, sha256: afterSha }],
      selected_argv: fileArgv,
      full_suite_argv: fullArgv,
      runner: { name: fixture.runner.name, version: runnerVersion },
      container: containerProfile(fixture, mountsFor, reportEnv),
      limits: { stage_deadline_ms: deadlineMs, ...(build ? { build_deadline_ms: build.deadlineMs } : {}) },
      ...(build ? { build: { fixture_command: build.fixture_command, argv: build.argv } } : {}),
      candidate: { patch_sha256: assertion.candidate.patch_sha256, assertion_record_sha256: assertionSha, generation_request_sha256: requestSha }
    };
    writeFileAtomic(join(runDir, "run-profile.json"), recordBytes(profile));
    const executor = deps.container ?? dockerExecutor();
    const { runStage, held, copied } = createStageRunner({
      build,
      runDir,
      runId,
      profileSha: recordSha256(profile),
      faultRecordSha: run.profile.fault_record_sha256,
      fixture,
      deadlineMs,
      tmp,
      copyRoots,
      mountsFor,
      targetRel: symbolTarget.file,
      faultSpan: plan.site.bytes,
      executor,
      clock: deps.clock,
      stages,
      stageRefs
    });
    // Every stage runs on its own fresh copy, in a folder no container has mounted before. A file
    // rewritten in a folder that an earlier container mounted can reach the next container half
    // written (seen once, under load, as a source file cut off mid-line): a new folder cannot.
    const freshCopy = (copy: "original" | "mutant"): string => {
      const root = join(mkdtempSync(join(tmp, `stage-${copy}-`)), "repo");
      cpSync(copyRoots[copy], root, { recursive: true, verbatimSymlinks: true });
      copied(copyRoots[copy], root);
      copyRoots[copy] = root;
      return root;
    };
    const go = (stage: StageName, copy: "original" | "mutant", argv: string[], faultPresent?: boolean): boolean => {
      // A stage that follows a rewrite already has its new copy (see `put`).
      if (copy !== "mutant" || !rewritten) freshCopy(copy);
      rewritten = false;
      return held(runStage(stage, copy, argv, reportEnv, undefined, faultPresent));
    };
    let rewritten = false;
    // What the container itself reads at the target's path, hashed inside the boundary.
    const seenInContainer = (): string | null => {
      const seen = executor({
        shape: fixture.shape,
        mounts: mountsFor("mutant", mkdtempSync(join(tmp, "out-hash-"))),
        env: {},
        workdir: WORK_REPO,
        command: ["node", "-e", TARGET_HASH_SOURCE, `${WORK_REPO}/${symbolTarget.file.split(sep).join("/")}`],
        deadlineMs
      });
      const text = seen.exitCode === 0 ? seen.stdout.trim() : "";
      return /^[0-9a-f]{64}$/.test(text) ? text : null;
    };
    // The faulty copy's target file is rewritten between stages: the fault-text control, the restore,
    // the original-text control. Each rewrite goes into a new copy, and the stage runs only if the
    // file holds the written bytes both on the host and as the container reads it.
    let targetInCopy = join(copyRoots.mutant, symbolTarget.file);
    const put = (bytes: Buffer): boolean => {
      targetInCopy = join(freshCopy("mutant"), symbolTarget.file);
      rewritten = true;
      writeFileSync(targetInCopy, bytes);
      const want = sha256Hex(bytes);
      return sha256Hex(readFileSync(targetInCopy)) === want && seenInContainer() === want;
    };
    const sequence = (): void => {
      if (!go("candidate_original", "original", fileArgv) || !cleanPass(stages.candidate_original, assertion)) return;
      if (!go("candidate_original_repeat", "original", fileArgv)) return;
      if (!go("candidate_fault", "mutant", fileArgv) || !go("candidate_fault_repeat", "mutant", fileArgv)) return;
      if (!go("fault_full_suite_with_candidate", "mutant", fullArgv)) return;
      if (!put(controls!.faultText)) return void (copyWriteFailed = "fault_text");
      if (!go("candidate_fault_text_control", "mutant", fileArgv, true)) return;
      if (!put(fileBytes) || sha256Hex(readFileSync(targetInCopy)) !== originalSha) return void (copyWriteFailed = "restore");
      if (!go("candidate_restored", "mutant", fileArgv, false)) return;
      if (!put(controls!.originalText)) return void (copyWriteFailed = "original_text");
      if (!go("candidate_original_text_control", "mutant", fileArgv, false)) return;
      go("full_suite_with_candidate", "original", fullArgv);
    };
    sequence();
  } catch (error) {
    // A refusal raised after the run folder exists leaves no half-written run behind.
    if (error instanceof ProbeFaultRefusal || error instanceof ProofRefusalError) rmSync(runDir, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const checkoutUnchanged = sha256Hex(readFileSync(tsjs.targetAbs)) === originalSha && trackedStatus(sourceRoot) === statusBefore;
  const expectedTargetSha: Partial<Record<StageName, string>> = {
    candidate_original: originalSha,
    candidate_original_repeat: originalSha,
    candidate_fault: plan.mutated_file_sha256,
    candidate_fault_repeat: plan.mutated_file_sha256,
    fault_full_suite_with_candidate: plan.mutated_file_sha256,
    candidate_fault_text_control: sha256Hex(controls!.faultText),
    candidate_restored: originalSha,
    candidate_original_text_control: sha256Hex(controls!.originalText),
    full_suite_with_candidate: originalSha
  };
  const outcome = classifyCandidate({
    stages,
    assertion,
    baseline: fixture.baselinePassing!,
    priorIds: run.originalSelected.filter((test) => test.file === applied.path).map((test) => `${test.file}\u0000${test.full_title}`),
    priorSkippedIds: run.originalSelected.filter((test) => test.file === applied.path && test.state === "pending").map((test) => `${test.file}\u0000${test.full_title}`),
    expectedTargetSha,
    copyWriteFailed,
    checkoutUnchanged,
    declaredColumns,
    faultRunScope: run.classification.scope
  });
  const changedBy = fixture.prNumber !== null ? `PR #${fixture.prNumber}` : `the change ${run.record.selection.base_commit.slice(0, 12)}..${run.record.identity.merged_commit.slice(0, 12)}`;
  const assisted = assertion.generation.assisted || run.oracle.assisted.flag;
  const verdict: CandidateVerdict = {
    version: CANDIDATE_VERDICT_VERSION,
    classifier_version: FAULT_CLASSIFIER_VERSION,
    run_id: runId,
    fault_run: { run_id: run.runId, manifest_sha256: run.manifestSha },
    generation_request_sha256: requestSha,
    assertion_record_sha256: recordSha256(assertion),
    fault_record_sha256: run.profile.fault_record_sha256,
    result: outcome.result,
    reason: outcome.reason,
    statement: candidateStatement(outcome, {
      symbol: run.record.identity.name,
      changedBy,
      fault: `${run.faultRecord.original_text}${run.faultRecord.replacement_text ? ` → ${run.faultRecord.replacement_text}` : " removed"}, line ${run.faultRecord.site.lines.start}`,
      missedBy: run.classification.scope === "full_suite" ? "the whole suite" : "the selected tests",
      title: assertion.test.full_title,
      at: `${assertion.assertion.file}:${assertion.assertion.line}`,
      agent: assertion.generation.agent,
      by: assertion.generation.by,
      assisted,
      oracleAssisted: run.oracle.assisted.flag
    }),
    assisted,
    attribution: { by: assertion.generation.by, agent: assertion.generation.agent, attempt: assertion.generation.attempt },
    new_test: { file: assertion.test.file, full_title: assertion.test.full_title, assertion: { file: assertion.assertion.file, line: assertion.assertion.line } },
    observed: outcome.observed,
    other_failures_on_fault: outcome.otherFailures,
    earlier_attempts: earlier.map((attempt) => ({ run_id: attempt.run_id, attempt: attempt.attempt, result: attempt.result, reason: attempt.reason })),
    limits: limitsFor(run.profile.runner.name),
    stages: stageRefs
  };
  writeFileAtomic(join(runDir, "classification.json"), recordBytes(verdict));
  writeRunManifest(runDir, runId, ORANGEPRO_VERSION);
  return { run_id: runId, run_dir: toWorkspaceRel(root, runDir), verdict };
}

function cleanPass(stage: StageObservation | undefined, assertion: AssertionRecord): boolean {
  const t = stage?.tests;
  return Boolean(t && !stage!.timed_out && stage!.exit_code === 0 && t.failed === 0 && t.hook_failures === 0 && t.pending === 0 && t.observed.some((test) => test.full_title === assertion.test.full_title && test.state === "passed"));
}

interface CandidateOutcome {
  result: CandidateResult;
  reason: string | null;
  observed: CandidateVerdict["observed"];
  otherFailures: CandidateVerdict["other_failures_on_fault"];
}

export function issueOf(stage: StageObservation | undefined): string | null {
  if (!stage) return "not_run";
  if (stage.boundary.failures.length > 0) return "boundary_check_failed";
  if (!stage.stopped) return "container_not_stopped";
  if (stage.timed_out) return "timeout";
  // Stopped after its report (verdict rules v1): the process did not end by itself, so the stage is never a clean one here.
  if (stage.process_did_not_exit) return "process_did_not_exit";
  if (stage.output_problems.some((problem) => problem.startsWith(REPORT_TAMPERED))) return REPORT_TAMPERED;
  // The repository's build did not finish in this stage's copy, so the stage did not run.
  const buildProblem = stage.output_problems.find((problem) => problem.startsWith("build_"));
  if (buildProblem) return buildProblem.startsWith(BUILD_TIMEOUT) ? BUILD_TIMEOUT : BUILD_FAILED;
  const t = stage.tests;
  if (!t || stage.report === null) return "runner_error";
  if (t.hook_failures > 0) return "hook_failure";
  const totals = t.runner_totals;
  if (!totals || totals.passes !== t.passed || totals.failures !== t.failed + t.hook_failures || totals.pending !== t.pending) return "runner_totals_mismatch";
  return null;
}

/** The failure was raised at the declared assertion: its file, its line, and the column where that assertion call names its check. */
export function atDeclared(test: ObservedTest | undefined, assertion: AssertionRecord, columns: number[]): boolean {
  if (!test?.failure || !test.failure.at_assertion || NOT_AN_ASSERTION_ERRORS.has(test.failure.name ?? "")) return false;
  const at = frameLocation(test.failure.first_frame);
  const column = frameColumn(test.failure.first_frame);
  return at !== null && at.file === assertion.assertion.file && at.line === assertion.assertion.line && column !== null && columns.includes(column);
}

/** Each test's outcome in a stage, with the line a failure was raised at: what a repeat must reproduce. */
function outcomes(stage: StageObservation | undefined): string {
  return (stage?.tests?.observed ?? [])
    .map((test) => `${test.file}\u0000${test.full_title}\u0000${test.state}\u0000${test.state === "failed" ? JSON.stringify(frameLocation(test.failure?.first_frame ?? null)) : ""}`)
    .sort()
    .join("\n");
}

/** Computed from the stage files, in the order of the pre-registration's section F (with amendment O). */
export function classifyCandidate(input: {
  stages: Partial<Record<StageName, StageObservation>>;
  assertion: AssertionRecord;
  baseline: number;
  priorIds: string[];
  /** Of those, the tests the repository itself skips in that file: the same ones must be skipped in every stage. */
  priorSkippedIds?: string[];
  /** The target file's sha256 each stage must have run on. */
  expectedTargetSha: Partial<Record<StageName, string>>;
  /** A rewrite of the faulty copy's target file that could not be confirmed, if any. */
  copyWriteFailed: "fault_text" | "restore" | "original_text" | null;
  checkoutUnchanged: boolean;
  /** The 1-based columns on the declared line where an assertion call names its check. */
  declaredColumns: number[];
  /** The fault run's scope: "full_suite" when the whole suite was already seen to pass on this fault. */
  faultRunScope: "selected" | "full_suite" | null;
}): CandidateOutcome {
  const { stages, assertion } = input;
  const title = assertion.test.full_title;
  const isMine = (test: ObservedTest): boolean => test.full_title === title && test.file === assertion.test.file;
  const observed: CandidateVerdict["observed"] = {};
  for (const [name, stage] of Object.entries(stages)) {
    const t = stage?.tests;
    const mine = t?.observed.filter(isMine) ?? [];
    observed[name] = {
      executed: t?.executed ?? 0,
      passed: t?.passed ?? 0,
      failed: t?.failed ?? 0,
      new_test: mine.length === 0 ? "missing" : mine[0]!.state,
      new_test_failed_at: mine[0]?.failure ? frameLocation(mine[0].failure.first_frame) : null
    };
  }
  let otherFailures: CandidateOutcome["otherFailures"] = [];
  const out = (result: CandidateResult, reason: string | null): CandidateOutcome => ({ result, reason, observed, otherFailures });
  if (!input.checkoutUnchanged) return out("blocked", "checkout_modified");
  for (const stage of Object.values(stages)) {
    const issue = issueOf(stage);
    if (issue === "boundary_check_failed" || issue === "container_not_stopped") return out("blocked", issue);
    // The repository's build did not finish in a copy: its stage did not run, and nothing is claimed.
    if (issue === BUILD_FAILED || issue === BUILD_TIMEOUT) return out("blocked", issue);
  }
  for (const [name, stage] of Object.entries(stages)) {
    // A build ran in the copy of the stage it is named for, on the same target bytes.
    const expected = input.expectedTargetSha[(name.startsWith("build_") ? name.slice("build_".length) : name) as StageName];
    if (stage && stage.copy_target_sha256 !== expected) return out("inconclusive", "stage_copy_mismatch");
  }
  const ids = (stage: StageObservation | undefined): string => (stage?.tests?.observed ?? []).map((test) => `${test.file}\u0000${test.full_title}`).sort().join("\n");
  const expectedIds = [...input.priorIds, `${assertion.test.file}\u0000${title}`].sort().join("\n");
  // The file's own skipped tests, as the fault run saw them: allowed, and only those.
  const expectedSkipped = [...(input.priorSkippedIds ?? [])].sort().join("\n");
  const skippedAsBefore = (stage: StageObservation): boolean =>
    stage.tests!.pending === (input.priorSkippedIds ?? []).length && stage.tests!.observed.filter((test) => test.state === "pending").map((test) => `${test.file}\u0000${test.full_title}`).sort().join("\n") === expectedSkipped;
  const cleanFile = (stage: StageObservation): boolean => {
    const t = stage.tests!;
    return t.failed === 0 && skippedAsBefore(stage) && stage.exit_code === 0 && ids(stage) === expectedIds && t.observed.some((test) => isMine(test) && test.state === "passed");
  };
  const caughtAtLine = (stage: StageObservation): boolean => {
    const t = stage.tests!;
    const mine = t.observed.find(isMine);
    return ids(stage) === expectedIds && skippedAsBefore(stage) && !t.observed.some((test) => test.state === "failed" && test !== mine) && atDeclared(mine, assertion, input.declaredColumns);
  };

  // D: the original copy with the new test, then again.
  const d = stages.candidate_original;
  const dIssue = issueOf(d);
  if (dIssue) return out("inconclusive", `original_${dIssue}`);
  const dt = d!.tests!;
  const mineD = dt.observed.filter(isMine);
  if (mineD.length !== 1) return out("candidate_failed", mineD.length === 0 ? "new_test_not_found" : "new_test_title_not_unique");
  if (dt.failed > 0 || d!.exit_code !== 0) return out("candidate_failed", mineD[0]!.state === "failed" ? "fails_on_original" : "breaks_another_test");
  if (!skippedAsBefore(d!)) return out("inconclusive", "a_test_was_skipped");
  if (ids(d) !== expectedIds) return out("inconclusive", "test_set_differs");
  const dr = stages.candidate_original_repeat;
  const drIssue = issueOf(dr);
  if (drIssue) return out("inconclusive", `original_repeat_${drIssue}`);
  if (outcomes(dr) !== outcomes(d)) return out("inconclusive", "candidate_not_deterministic");

  // E: the same fault, then again.
  const e = stages.candidate_fault;
  const eIssue = issueOf(e);
  if (eIssue) return out("inconclusive", `fault_${eIssue}`);
  const et = e!.tests!;
  if (ids(e) !== expectedIds) return out("inconclusive", "test_set_differs_on_fault");
  const mineE = et.observed.find(isMine);
  if (!skippedAsBefore(e!) || mineE?.state === "pending") return out("inconclusive", "a_test_was_skipped_on_fault");
  if (mineE?.state === "passed") return out("not_caught", null);
  if (et.observed.some((test) => test.state === "failed" && test !== mineE)) return out("caught_off_assertion", "other_tests_failed");
  if (!atDeclared(mineE, assertion, input.declaredColumns)) return out("caught_off_assertion", "not_at_the_declared_line");
  const er = stages.candidate_fault_repeat;
  const erIssue = issueOf(er);
  if (erIssue) return out("inconclusive", `fault_repeat_${erIssue}`);
  if (outcomes(er) !== outcomes(e)) return out("inconclusive", "candidate_not_deterministic");
  if (!atDeclared(er!.tests!.observed.find(isMine), assertion, input.declaredColumns)) return out("inconclusive", "candidate_not_deterministic");

  // E2: the whole suite with the new test on the fault: one failure, the new test, at its line.
  const e2 = stages.fault_full_suite_with_candidate;
  const e2Issue = issueOf(e2);
  if (e2Issue) return out("inconclusive", `fault_full_suite_${e2Issue}`);
  const e2t = e2!.tests!;
  const failedE2 = e2t.observed.filter((test) => test.state === "failed");
  const mineE2 = failedE2.find(isMine);
  otherFailures = failedE2.filter((test) => test !== mineE2).map((test) => ({ file: test.file, full_title: test.full_title }));
  if (e2t.executed === input.baseline + 1 && mineE2 && atDeclared(mineE2, assertion, input.declaredColumns) && otherFailures.length > 0) {
    // The fault run saw the whole suite pass on this fault, or these tests also fail with the new test on the original:
    // then the new test makes them fail, they do not catch the fault.
    const failsOnOriginal = (stages.full_suite_with_candidate?.tests?.observed ?? []).some((test) => test.state === "failed" && otherFailures.some((other) => other.file === test.file && other.full_title === test.full_title));
    return out("inconclusive", input.faultRunScope === "full_suite" || failsOnOriginal ? "new_test_breaks_other_tests" : "existing_tests_also_catch");
  }
  if (e2t.executed !== input.baseline + 1 || failedE2.length !== 1 || !mineE2 || !atDeclared(mineE2, assertion, input.declaredColumns)) return out("inconclusive", "fault_full_suite_differs");

  // The fault with the original line's text kept in a comment: a test of the behavior still fails at its line.
  if (input.copyWriteFailed === "fault_text") return out("inconclusive", "text_control_not_written");
  const ft = stages.candidate_fault_text_control;
  const ftIssue = issueOf(ft);
  if (ftIssue) return out("inconclusive", `fault_text_control_${ftIssue}`);
  if (!caughtAtLine(ft!)) return out("inconclusive", "mutation_aware");

  // F: the faulty copy restored.
  if (input.copyWriteFailed === "restore") return out("inconclusive", "restore_not_verified");
  const f = stages.candidate_restored;
  const fIssue = issueOf(f);
  if (fIssue) return out("inconclusive", `restored_${fIssue}`);
  if (!cleanFile(f!)) return out("inconclusive", "restored_failed");

  // The original with the faulty line's text kept in a comment: a test of the behavior still passes.
  if (input.copyWriteFailed === "original_text") return out("inconclusive", "text_control_not_written");
  const ot = stages.candidate_original_text_control;
  const otIssue = issueOf(ot);
  if (otIssue) return out("inconclusive", `original_text_control_${otIssue}`);
  if (!cleanFile(ot!)) return out("inconclusive", "mutation_aware");

  // G: the whole suite with the new test on the original.
  const g = stages.full_suite_with_candidate;
  const gIssue = issueOf(g);
  if (gIssue) return out("inconclusive", `full_suite_${gIssue}`);
  const gt = g!.tests!;
  if (gt.failed > 0 || g!.exit_code !== 0 || gt.executed !== input.baseline + 1 || gt.passed !== input.baseline + 1) return out("inconclusive", "full_suite_with_candidate_differs");
  return out("verified_gap", null);
}

const CANDIDATE_REASON_WORDS: Record<string, string> = {
  checkout_modified: "the checkout changed during the run",
  boundary_check_failed: "the container boundary check failed",
  container_not_stopped: "a container could not be confirmed stopped",
  stage_copy_mismatch: "a stage did not run on the bytes it should have",
  new_test_not_found: "the new test did not run under the title the record gives",
  new_test_title_not_unique: "two tests have the new test's title",
  fails_on_original: "the new test fails on the original code",
  breaks_another_test: "another test fails once the new test is added",
  a_test_was_skipped: "a test was skipped",
  a_test_was_skipped_on_fault: "a test was skipped on the fault",
  test_set_differs: "a different set of tests ran than the file holds plus the new test",
  test_set_differs_on_fault: "a different set of tests ran on the fault",
  candidate_not_deterministic: "the new test's file gave different results when run again",
  other_tests_failed: "other tests failed on the fault too",
  not_at_the_declared_line: "the new test failed on the fault, but not at its declared line",
  existing_tests_also_catch: "existing tests outside the selected files also fail on the fault, so they catch it already",
  new_test_breaks_other_tests: "other tests fail once the new test runs beside them, so the new test interferes with them",
  fault_full_suite_differs: "the whole suite with the new test did not fail on the fault at the new test alone",
  text_control_not_written: "a text control could not be written into the copy",
  mutation_aware: "the new test's result changed when only the other version's code was added beside the site, never run, so it follows the code's text rather than testing its behavior",
  restore_not_verified: "restoring the original bytes could not be confirmed",
  restored_failed: "the new test's file did not pass after restoring the original",
  full_suite_with_candidate_differs: "the whole suite with the new test did not pass, or did not count one more test"
};

const STAGE_WORDS: Record<string, string> = {
  original: "on the original",
  original_repeat: "on the original, the second time",
  fault: "on the fault",
  fault_repeat: "on the fault, the second time",
  fault_full_suite: "for the whole suite on the fault",
  fault_text_control: "on the fault with the original's code beside it, never run",
  restored: "after restoring the original",
  original_text_control: "on the original with the fault's code beside it, never run",
  full_suite: "for the whole suite on the original"
};
const ISSUE_WORDS: Record<string, string> = {
  not_run: "the stage did not run",
  timeout: "the stage timed out",
  runner_error: "the test runner gave no clean account",
  hook_failure: "a setup hook failed",
  runner_totals_mismatch: "the runner's totals disagree with its report",
  report_tampered: "the runner's report did not arrive as the one signed report the reporter writes"
};

/** Plain words for a reason code, including a stage's issue (`fault_repeat_timeout`). */
export function candidateReasonWords(reason: string | null): string {
  if (!reason) return "";
  if (CANDIDATE_REASON_WORDS[reason]) return CANDIDATE_REASON_WORDS[reason]!;
  for (const [stage, where] of Object.entries(STAGE_WORDS).sort((a, b) => b[0].length - a[0].length)) {
    const issue = reason.startsWith(`${stage}_`) ? reason.slice(stage.length + 1) : null;
    if (issue && ISSUE_WORDS[issue]) return `${ISSUE_WORDS[issue]} ${where}`;
  }
  return reason;
}

function candidateStatement(
  outcome: CandidateOutcome,
  ctx: { symbol: string; changedBy: string; fault: string; missedBy: string; title: string; at: string; agent: string; by: string; assisted: boolean; oracleAssisted: boolean }
): string {
  const where = `in ${ctx.symbol}, which ${ctx.changedBy} changed (${ctx.fault})`;
  const words = candidateReasonWords(outcome.reason);
  let sentence: string;
  if (outcome.result === "verified_gap") {
    sentence = `A new test catches a fault ${ctx.missedBy} missed, ${where}: "${ctx.title}" passes on the original and after the fault is removed, and fails at its own assertion (${ctx.at}) on the fault; with it, the whole suite fails on the fault at that test alone. Each result held when run again, and with the other version's code kept beside the site, never run.`;
  } else if (outcome.result === "not_caught") {
    sentence = `The new test "${ctx.title}" passes with the fault ${where}: it does not catch it.`;
  } else if (outcome.result === "candidate_failed") {
    sentence = `The new test cannot be used: ${words}.`;
  } else if (outcome.result === "caught_off_assertion") {
    sentence = `No claim: ${words}.`;
  } else {
    const others = outcome.otherFailures.length > 0 && (outcome.reason === "existing_tests_also_catch" || outcome.reason === "new_test_breaks_other_tests") ? ` (${outcome.otherFailures.map((test) => `"${test.full_title}"`).join(", ")})` : "";
    sentence = `No claim about the new test ${where}: ${words}${others}.`;
  }
  if (!ctx.assisted) return sentence;
  const who = ctx.by === "host_agent" ? `the coding agent ${ctx.agent}, which` : ctx.by === "provider" ? `the model ${ctx.agent}, which` : `${ctx.agent}, who`;
  return `${sentence} Assisted: the test was written by ${who} saw the fault in the brief${ctx.oracleAssisted ? "; the target and the fault were known before the run" : ""}.`;
}

/** Plain lines for the terminal. */
export function renderVerifyTest(result: VerifyTestResult): string[] {
  const v = result.verdict;
  const lines = [`Result: ${v.result}${v.reason ? ` — ${v.reason}` : ""}`, v.statement];
  for (const [stage, o] of Object.entries(v.observed)) {
    lines.push(`  ${stage}: ${o.executed} ran, ${o.passed} passed, ${o.failed} failed; new test ${o.new_test}${o.new_test_failed_at ? ` at ${o.new_test_failed_at.file}:${o.new_test_failed_at.line}` : ""}`);
  }
  if (v.earlier_attempts.length > 0) lines.push(`Earlier attempts: ${v.earlier_attempts.map((a) => `${a.attempt} ${a.result}${a.reason ? ` (${a.reason})` : ""}`).join("; ")}`);
  for (const limit of v.limits) lines.push(`Not established: ${limit}`);
  lines.push(`Run folder: ${result.run_dir} (MANIFEST.json lists every file with its sha256)`);
  return lines;
}

export function renderTestBrief(result: TestBriefResult): string[] {
  return [`Brief written: ${result.brief} (brief.md and generation-request.json, sha256 ${result.generation_request_sha256.slice(0, 12)}…)`, `Run folder: ${result.run_dir}`, draftProviderLine(result.draft_provider)];
}
