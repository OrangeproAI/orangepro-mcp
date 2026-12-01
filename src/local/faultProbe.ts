import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BOUNDARY_PROBE_SOURCE,
  boundaryFailures,
  boundaryProbeRequest,
  containerUser,
  dockerExecutor,
  OPRO_DIR,
  shapeEnvNames,
  WORK_OUT,
  WORK_REPO,
  type ContainerExecutor,
  type ContainerMount,
  type ContainerRequest,
  type ContainerShape
} from "./boundary.js";
import { approvalMatch } from "./contracts/approvalBinding.js";
import { canonicalJson, newRunId, recordBytes, recordSha256, sha256Hex, writeFileAtomic, writeRunManifest } from "./contracts/io.js";
import { checkOracle, oracleDraftSha256, type Oracle } from "./contracts/oracle.js";
import type { AddonProvenance } from "./pluginApi.js";
import { EDIT_OPERATOR, editForTarget, FAULT_OPERATORS, faultRecordOf, parseFaultSpec, planEdit, planFault, type FaultEditInput, type FaultPlan, type FaultRecord } from "./contracts/faultRecord.js";
import { locationEditArgs } from "./contracts/location.js";
import { buildPlanOf, installedRunner, keptManagerCommands, MOCHA_ENTRY, MOCHA_NO_REPO_CONFIG, MOCHA_REPORTER_TARGET, insideRepoPath, OPRO_BIN_DIR, runnerMounts, STAGE_PATH, workspaceNodeModules, runnerPlanOf, syntaxArgv, testArgv, witnessArgv, witnessTarget, type RunnerPlan } from "./chainRunner.js";
import { REACH_MARK_ENV, reachMarkedBytes, textControls } from "./candidateTest.js";
import {
  CLASSIFICATION_VERSION,
  FAULT_CLASSIFIER_VERSION,
  RUN_PROFILE_VERSION,
  STAGE_OBSERVATION_VERSION,
  VERDICT_RULES_VERSION,
  type Classification,
  type FaultClass,
  type FileRef,
  type ObservedTest,
  type RunProfile,
  type StageName,
  type StageObservation
} from "./contracts/receipt.js";
import { TARGET_RECORD_VERSION, type TargetRecord } from "./contracts/targetRecord.js";
import { resolveTargetSymbol, targetLanguage } from "./ledger.js";
import { defaultDynamicProofRunner, dynamicProofSpikePath, ProofRefusalError, proofPreflight, runBoundSpike, type DynamicProofRunner } from "./operations.js";
import { resolveContained, toWorkspaceRel } from "./reprove/paths.js";
import { redactSecrets } from "./util/redact.js";
import type { Clock } from "./util/time.js";
import { ORANGEPRO_VERSION } from "./version.js";
import { checkBuild } from "./buildInfo.js";
import { loadGraph, workspacePaths } from "./workspace.js";

// `opro probe-fault` (milestone A2): one exact, recorded fault inside a function a change
// touched, checked to matter, and run against named existing tests, the original copy
// and the faulty copy side by side, every command inside the execution boundary. The
// result is computed from what the runs observed, written as files with hashes, and
// says only what was observed: caught by the selected tests, missed by them (or by the
// whole suite, when it ran), or why no claim can be made.

export const PROBE_FAULT_REFUSALS = [
  "invalid_fault_spec",
  "unsupported_route",
  "oracle_invalid",
  "oracle_mismatch",
  "witness_mismatch",
  "fixture_invalid",
  "fixture_mismatch",
  "profile_option_not_allowed",
  "tests_invalid",
  "not_installed",
  "prepare_failed",
  "oracle_not_approved"
] as const;
export type ProbeFaultRefusalCode = (typeof PROBE_FAULT_REFUSALS)[number];

/** Refused before any run: no result exists. */
export class ProbeFaultRefusal extends Error {
  readonly code: string;
  constructor(code: ProbeFaultRefusalCode | string, detail: string, command = "probe-fault") {
    super(`${command} refused (${code}): ${detail}`);
    this.name = "ProbeFaultRefusal";
    this.code = code;
  }
}

export interface ProbeFaultOptions {
  /** A record from `opro changed-targets --json`. */
  target_record: unknown;
  /** `<operator>@<byte offset>` in the target file. Not read when `fault_edit` is given. */
  fault: string;
  /** The fault as its own edit, in place of an operator: the target's location with its edit, and the original text. */
  fault_edit?: FaultEditInput;
  oracle: unknown;
  /** The fixture manifest's bytes, exactly as on disk (its hash is recorded). */
  fixture_bytes: Buffer;
  /** Selected existing test files, relative to the source root. */
  tests: string[];
  /** The witness script's bytes; its sha256 must be the oracle's. */
  witness_bytes: Buffer;
  full_suite?: boolean;
  source?: string;
  rationale?: string;
  /** Set only when an add-on chose the fault; written into the run profile. */
  addon?: AddonProvenance;
  /** Run an expected behavior whose approval is only "proposed". Off by default; the run profile records it. */
  allow_proposed_oracle?: boolean;
  /** Set only when this fault is one of several proposed candidates; written into the run profile. */
  candidates?: import("./contracts/receipt.js").CandidateTrail;
  /** Set only when the approval came with the candidate and the caller accepted it; the hashes are computed here. */
  supplied_approval?: { via: string };
}

export interface ProbeFaultDeps {
  clock: Clock;
  container?: ContainerExecutor;
  dynamicProofRunner?: DynamicProofRunner;
  runId?: () => string;
  stageDeadlineMs?: number;
}

export interface ProbeFaultResult {
  run_id: string;
  /** Workspace-relative run folder. */
  run_dir: string;
  fault_record: FaultRecord;
  classification: Classification;
}

export const DEFAULT_STAGE_DEADLINE_MS = 300_000;
export const REPORTER_TARGET = MOCHA_REPORTER_TARGET;
export const WITNESS_STORED = "inputs/witness.cjs";
export { MOCHA_ENTRY, MOCHA_NO_REPO_CONFIG, insideRepoPath };
const MAX_REPORT_BYTES = 64 * 1024 * 1024;

/**
 * How every test stage reports (FP-4): the reporter signs one frame on stdout with a per-stage key it
 * reads from stdin when it loads, before any test file exists. Nothing is read from the output folder.
 */
export const REPORT_ENV: Record<string, string> = { OPRO_DYNAMIC_PROOF_FRAME: "1" };
const FRAME_MARK = "OPRO-FRAME";
const FRAME_RE = /<<OPRO-FRAME:v1:([0-9a-f]{64}):([A-Za-z0-9+/=]*)>>/;
/** The output-problem prefix that makes a stage's account unusable: someone other than the reporter spoke, or it did not. */
export const REPORT_TAMPERED = "report_tampered";

/**
 * The stage's report from its output: exactly one frame, on stdout, whose HMAC verifies with the
 * stage's key. Anything else (no frame, two, one on stderr, a bad signature) is a problem, never a report.
 */
export function readReportFrame(stdout: string, stderr: string, key: Buffer): { bytes: Buffer } | { problem: string } {
  const count = (text: string): number => text.split(FRAME_MARK).length - 1;
  const inOut = count(stdout);
  const inErr = count(stderr);
  if (inOut + inErr === 0) return { problem: "the reporter wrote no signed report (the run stopped, or something kept it from writing)" };
  if (inOut + inErr > 1 || inErr > 0) return { problem: `${inOut + inErr} report frames were written; only the reporter's one counts` };
  const match = FRAME_RE.exec(stdout);
  if (!match) return { problem: "the report frame is malformed" };
  const expected = createHmac("sha256", key).update(match[2]!, "latin1").digest();
  const given = Buffer.from(match[1]!, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { problem: "the report frame's signature does not verify" };
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.length > MAX_REPORT_BYTES) return { problem: `the report is larger than ${MAX_REPORT_BYTES} bytes` };
  return { bytes };
}
const MAX_COVERAGE_FILE_BYTES = 256 * 1024 * 1024;

// ── the fixture manifest ─────────────────────────────────────────────────────────

export interface FixtureProfile {
  mergedSha: string;
  prNumber: number | null;
  shape: ContainerShape;
  node: string | null;
  /** The runner the fixture names, with the options a stage takes from it. */
  runner: RunnerPlan;
  /** The same plan under its first name, kept for a Mocha fixture's readers. */
  mocha: { options: string[]; operands: string[] };
  baselinePassing: number | null;
  /** How many tests the repository itself skips in its whole suite, as the fixture recorded. */
  baselinePending: number;
  /** The repository's build command, as the fixture names it (checked against the checkout when a run starts). */
  buildCommand: unknown;
  /** The time one build may take. */
  buildDeadlineSeconds: number | null;
  /** Plain, non-secret variables every stage gets, as the fixture names them. */
  variables: Record<string, string>;
}

/**
 * The repository's own Mocha options, from the fixture's full-suite command. Only options
 * that change how tests run, never what is loaded from outside the repository, are taken;
 * its reporter is replaced by OrangePro's and its folder operands are kept for the whole
 * suite only. Anything else refuses the run.
 */
export function mochaPlanOf(expanded: unknown): { options: string[]; operands: string[] } {
  const refuse = (detail: string): never => {
    throw new ProbeFaultRefusal("profile_option_not_allowed", detail);
  };
  if (!Array.isArray(expanded) || expanded[0] !== "mocha" || !expanded.every((part) => typeof part === "string")) {
    return refuse("the fixture's commands.full_suite_expanded must be a Mocha command line, starting with `mocha`.");
  }
  const plan = runnerPlanOf(expanded, refuse);
  return { options: plan.options, operands: plan.operands };
}

// A variable a fixture may not set: one whose name looks like a secret, and the ones a stage sets itself.
// The four git identity names are the only ones allowed although they hold a secret-looking word (AUTH in AUTHOR).
const SECRET_LOOKING = /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i;
const GIT_IDENTITY_VARIABLES = new Set(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]);
const STAGE_OWN_VARIABLE = /^(HOME|PATH|CI|NODE_ENV|NODE_OPTIONS|NODE_V8_COVERAGE|OPRO_.*|COREPACK_.*|npm_config_.*)$/i;

/**
 * The fixture's `environment.variables`: plain names and plain one-line values. A name is refused when it
 * holds KEY, TOKEN, SECRET, PASSWORD, AUTH or CREDENTIAL anywhere (API_KEY, APIKEY, ACCESSTOKEN, OAUTH), except
 * exactly GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL, or when a stage sets
 * that variable itself.
 */
export function fixtureVariablesOf(value: unknown, refuse: (detail: string) => never): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return refuse("environment.variables must be an object of names and plain values.");
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) refuse(`environment.variables: ${name} is not a plain variable name.`);
    if (!GIT_IDENTITY_VARIABLES.has(name) && SECRET_LOOKING.test(name)) refuse(`environment.variables: ${name} looks like a secret by its name; a fixture carries plain values only.`);
    if (STAGE_OWN_VARIABLE.test(name)) refuse(`environment.variables: ${name} is set by the stage itself and cannot be given by a fixture.`);
    if (typeof raw !== "string" || !/^[\x20-\x7E]{0,200}$/.test(raw)) refuse(`environment.variables: the value of ${name} must be one plain line of at most 200 characters.`);
    out[name] = raw as string;
  }
  return out;
}

export function readFixture(bytes: Buffer): FixtureProfile {
  const refuse = (detail: string): never => {
    throw new ProbeFaultRefusal("fixture_invalid", detail);
  };
  let manifest: Record<string, any>;
  try {
    manifest = JSON.parse(bytes.toString("utf8")) as Record<string, any>;
  } catch {
    return refuse("the fixture manifest is not valid JSON.");
  }
  if (manifest?.schema !== "orangepro.fixture_manifest.v1") refuse("the fixture manifest is not an orangepro.fixture_manifest.v1 file.");
  const merged = manifest.source?.merged_sha;
  if (typeof merged !== "string" || !/^[0-9a-f]{40}$/.test(merged)) refuse("source.merged_sha must be a full commit id.");
  const env = manifest.environment ?? {};
  const limits = manifest.limits ?? {};
  // A leading letter or digit: a value starting with `-` would be read by docker as an option.
  if (typeof env.image !== "string" || !/^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/.test(env.image)) refuse("environment.image must be an image pinned by digest.");
  if (typeof env.platform !== "string" || !/^[a-z0-9]+\/[a-z0-9]+$/.test(env.platform)) refuse("environment.platform must be like linux/arm64.");
  if (env.node !== undefined && (typeof env.node !== "string" || !/^v\d+\.\d+\.\d+$/.test(env.node))) refuse("environment.node must be like v22.23.3 when given.");
  if (typeof limits.memory !== "string" || !/^[1-9]\d*[kmg]$/.test(limits.memory)) refuse("limits.memory must be like 4g.");
  if (!Number.isInteger(limits.cpus) || limits.cpus < 1) refuse("limits.cpus must be a positive whole number.");
  if (!Number.isInteger(limits.processes) || limits.processes < 16) refuse("limits.processes must be a whole number of at least 16.");
  if (!Number.isInteger(limits.container_deadline_seconds) || limits.container_deadline_seconds < 1) refuse("limits.container_deadline_seconds must be a positive whole number.");
  const pr = manifest.source?.pr?.number;
  const passing = manifest.baseline?.passing;
  const runner = runnerPlanOf(manifest.commands?.full_suite_expanded, (detail) => {
    throw new ProbeFaultRefusal("profile_option_not_allowed", detail);
  });
  return {
    mergedSha: merged,
    prNumber: Number.isInteger(pr) ? pr : null,
    shape: {
      image: env.image,
      platform: env.platform,
      memory: limits.memory,
      cpus: String(limits.cpus),
      processes: limits.processes,
      deadlineSeconds: limits.container_deadline_seconds
    },
    node: typeof env.node === "string" ? env.node : null,
    runner,
    mocha: { options: runner.options, operands: runner.operands },
    baselinePassing: Number.isInteger(passing) && passing > 0 ? passing : null,
    baselinePending: Number.isInteger(manifest.baseline?.pending) && manifest.baseline.pending > 0 ? manifest.baseline.pending : 0,
    buildCommand: manifest.commands?.build,
    buildDeadlineSeconds: Number.isInteger(limits.build_deadline_seconds) && limits.build_deadline_seconds > 0 ? limits.build_deadline_seconds : null,
    variables: fixtureVariablesOf(env.variables, refuse)
  };
}

// ── reading what a stage observed ────────────────────────────────────────────────

const NOT_AN_ASSERTION = new Set(["TypeError", "ReferenceError", "SyntaxError", "RangeError"]);

function firstFrame(stack: unknown): string | null {
  if (typeof stack !== "string") return null;
  const line = stack.split("\n").find((entry) => /^\s+at\s/.test(entry));
  return line ? line.trim() : null;
}

/**
 * The file and line one V8 frame names. The file may hold spaces and parentheses:
 * `at fn (test/(group)/a b.test.js:4:12)`, `at test/x.js:4:12`, `at async file:///…/x.mjs:4:12`.
 */
function frameParts(frame: string): { file: string; line: number; column: number } | null {
  let match: RegExpExecArray | null = null;
  if (frame.endsWith(")")) {
    // The location is the first " (…)" whose content ends in :line:col; the path may itself hold " (" or ")".
    for (let at = frame.indexOf(" ("); at >= 0 && !match; at = frame.indexOf(" (", at + 1)) {
      match = /^ \((.+):(\d+):(\d+)\)$/.exec(frame.slice(at));
    }
  } else {
    match = /^at (?:async )?(.+):(\d+):(\d+)$/.exec(frame);
  }
  if (!match) return null;
  const file = match[1]!.startsWith("file://") ? fileURLToPath(match[1]!) : match[1]!;
  return { file: posix.resolve(WORK_REPO, file), line: Number(match[2]), column: Number(match[3]) };
}

/** The 1-based column one V8 frame names, or null. */
export function frameColumn(frame: string | null): number | null {
  return frame ? (frameParts(frame)?.column ?? null) : null;
}

/** Where one stack frame points: its file (as a repository path) and line, or null. */
export function frameLocation(frame: string | null): { file: string; line: number } | null {
  const parts = frame ? frameParts(frame) : null;
  return parts ? { file: repoRel(parts.file), line: parts.line } : null;
}

/** Where a failure was raised: the first stack frame's file (as a repository path) and line, or null. */
export function failureLocation(stack: unknown): { file: string; line: number } | null {
  return frameLocation(firstFrame(stack));
}

/**
 * Where an error really came from when its stack was rewritten to start at the test's call:
 * supertest puts the test's frames first, then a `----` line, then the frames where the error
 * was raised. Null when the stack has no such line.
 */
export function rewrittenOrigin(stack: unknown): { file: string; line: number } | null {
  if (typeof stack !== "string") return null;
  const lines = stack.split("\n");
  const separator = lines.findIndex((line) => line.trim() === "----");
  if (separator < 0) return null;
  const frame = lines.slice(separator + 1).find((line) => /^\s+at\s/.test(line));
  return frame ? frameLocation(frame.trim()) : null;
}

export const NOT_AN_ASSERTION_ERRORS: ReadonlySet<string> = NOT_AN_ASSERTION;

/**
 * "At an assertion" (classifier v2, tightened for A3 on the owner's direction): the
 * failure's first stack frame is a line of the failing test's own file, and the error
 * is not a TypeError, ReferenceError, SyntaxError or RangeError. An AssertionError, or
 * an error carrying `expected` and `actual`, raised inside the library under test no
 * longer counts by itself: only the test's own line does. When the stack was rewritten
 * to start at the test's call, the frame it was really raised at must not be repository
 * code outside the test.
 */
export function failedAtAssertion(detail: Record<string, unknown> | undefined, testFile: string): boolean {
  if (!detail) return false;
  const name = String(detail.name ?? detail.constructorName ?? "");
  if (NOT_AN_ASSERTION.has(name)) return false;
  const at = failureLocation(detail.stack);
  if (at === null || at.file !== testFile) return false;
  // A rewritten stack (supertest) names the test's line first; where the error was raised must be the
  // test itself, an installed library (the assertion code), or Node: never the code under test.
  const origin = rewrittenOrigin(detail.stack);
  return origin === null || origin.file === testFile || origin.file.startsWith("node_modules/") || origin.file.startsWith("node:");
}

/**
 * The runner stopped the test at its own per-test time limit: Mocha by its error code, node:test by the kind
 * its event names, Vitest and Jest by the fixed first words of their message. Never the stage's deadline.
 */
export function runnerTimedOut(detail: Record<string, unknown> | undefined): boolean {
  if (!detail) return false;
  if (detail.code === "ERR_MOCHA_TIMEOUT" || detail.failureType === "testTimeoutFailure") return true;
  const message = String(detail.message ?? "").split("\n")[0] ?? "";
  return /^Test timed out in \d+ ?ms\b/.test(message) || /^(thrown: )?"?Exceeded timeout of \d+ ?ms for a test\b/.test(message);
}

function repoRel(file: unknown): string {
  const text = typeof file === "string" ? file : "";
  return text.startsWith(`${WORK_REPO}/`) ? text.slice(WORK_REPO.length + 1) : text;
}

export function testsFromReport(report: any): NonNullable<StageObservation["tests"]> {
  const observed: ObservedTest[] = [];
  for (const suite of Array.isArray(report?.testResults) ? report.testResults : []) {
    for (const entry of Array.isArray(suite?.assertionResults) ? suite.assertionResults : []) {
      const state = entry.status === "passed" || entry.status === "failed" || entry.status === "pending" ? entry.status : null;
      if (!state) continue;
      const file = repoRel(entry.file ?? suite.name);
      const detail = Array.isArray(entry.failureDetails) ? (entry.failureDetails[0] as Record<string, unknown> | undefined) : undefined;
      observed.push({
        file,
        full_title: String(entry.fullName ?? ""),
        state,
        hook: entry.failurePhase === "hook",
        duration_ms: typeof entry.duration === "number" ? entry.duration : null,
        failure:
          state === "failed"
            ? {
                name: typeof detail?.name === "string" ? detail.name : typeof detail?.constructorName === "string" ? (detail.constructorName as string) : null,
                message: redactSecrets(String(detail?.message ?? "").split("\n")[0] ?? "").slice(0, 500),
                first_frame: firstFrame(detail?.stack),
                at_assertion: failedAtAssertion(detail, file),
                ...(runnerTimedOut(detail) ? { timed_out: true as const } : {})
              }
            : null
      });
    }
  }
  const totals = report?.stats;
  return {
    executed: observed.filter((test) => !test.hook && (test.state === "passed" || test.state === "failed")).length,
    passed: observed.filter((test) => test.state === "passed").length,
    failed: observed.filter((test) => test.state === "failed" && !test.hook).length,
    pending: observed.filter((test) => test.state === "pending").length,
    hook_failures: observed.filter((test) => test.hook).length,
    runner_totals:
      totals && typeof totals === "object"
        ? { tests: totals.tests ?? null, passes: totals.passes ?? null, failures: totals.failures ?? null, pending: totals.pending ?? null }
        : null,
    observed
  };
}

/** The URL V8 coverage gives a file in the container: percent-encoded, like Node's own. */
export function containerFileUrl(repoPath: string): string {
  return pathToFileURL(posix.join(WORK_REPO, repoPath)).href;
}

/**
 * The fault span's execution count from V8 block coverage: the innermost range that
 * contains it. 0 when the run covered repository files but never loaded this one; null
 * when the coverage shows no repository file at all (coverage did not work).
 */
export function faultSpanCount(coverageFiles: unknown[], scriptUrl: string, fileBytes: Buffer, span: { start: number; end: number }): number | null {
  const charStart = fileBytes.subarray(0, span.start).toString("utf8").length;
  const charEnd = fileBytes.subarray(0, span.end).toString("utf8").length;
  const repoPrefix = `${pathToFileURL(WORK_REPO).href}/`;
  let sawRepo = false;
  let loaded = false;
  let total = 0;
  for (const file of coverageFiles) {
    for (const script of Array.isArray((file as any)?.result) ? (file as any).result : []) {
      if (typeof script?.url === "string" && script.url.startsWith(repoPrefix)) sawRepo = true;
      if (script?.url !== scriptUrl) continue;
      loaded = true;
      let best: { width: number; count: number } | null = null;
      for (const fn of Array.isArray(script.functions) ? script.functions : []) {
        for (const range of Array.isArray(fn?.ranges) ? fn.ranges : []) {
          if (range.startOffset <= charStart && charEnd <= range.endOffset) {
            const width = range.endOffset - range.startOffset;
            if (!best || width <= best.width) best = { width, count: range.count };
          }
        }
      }
      if (!best) return null;
      total += best.count;
    }
  }
  if (loaded) return total;
  return sawRepo ? 0 : null;
}

/**
 * Read one file the container left in its output folder. The folder is untrusted: the
 * code under test can write to it, so a link, a device, a folder or an oversized file is
 * never read (a link could point at any file on this machine).
 */
function readUntrustedFile(abs: string, maxBytes: number): { bytes: Buffer } | { problem: string } {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return { problem: "missing" };
  }
  if (!st.isFile()) return { problem: st.isSymbolicLink() ? "a symbolic link" : "not a regular file" };
  if (st.size > maxBytes) return { problem: `larger than ${maxBytes} bytes` };
  let fd: number | null = null;
  try {
    fd = openSync(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > maxBytes) return { problem: "changed while being read" };
    const bytes = Buffer.alloc(fst.size);
    let read = 0;
    while (read < fst.size) {
      const n = readSync(fd, bytes, read, fst.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return { bytes: bytes.subarray(0, read) };
  } catch {
    return { problem: "could not be opened as a regular file" };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// ── classification ───────────────────────────────────────────────────────────────

export interface ClassifyInput {
  stages: Partial<Record<StageName, StageObservation>>;
  parses: boolean;
  full_suite_requested: boolean;
  checkout_unchanged: boolean;
  /** Repository paths of the selected test files. */
  selected_files: string[];
  /** No test file was selected: the one run on each copy is the whole suite, and the claim is about the whole suite. */
  whole_suite_only?: boolean;
  /** The fixture's recorded passing count for the whole suite. */
  baseline_passing: number | null;
  /** The fixture's recorded count of tests the repository itself skips in its whole suite (0 when it records none). */
  baseline_pending?: number;
}

export interface ClassifyOutput {
  classification: FaultClass;
  scope: "selected" | "full_suite" | null;
  reason: string | null;
  caught_by: Classification["caught_by"];
  behavioral_difference: Classification["behavioral_difference"];
  reached_by_selected_tests: Classification["reached_by_selected_tests"];
  also_failed_off_assertion?: Classification["also_failed_off_assertion"];
  process_did_not_exit?: true;
  /** Present only when a finer verdict rule applied; without it the result is what the v2 classifier alone gives. */
  verdict_rules?: typeof VERDICT_RULES_VERSION;
}

const idOf = (test: ObservedTest): string => `${test.file}\u0000${test.full_title}`;

interface NewFailure {
  file: string;
  full_title: string;
  at_assertion: boolean;
  timed_out: boolean;
  error: string | null;
}

/** Tests that passed on the original and failed on the fault. */
function newFailures(original: NonNullable<StageObservation["tests"]>, fault: NonNullable<StageObservation["tests"]>): NewFailure[] {
  const before = new Map(original.observed.map((test) => [idOf(test), test]));
  return fault.observed
    .filter((test) => test.state === "failed" && before.get(idOf(test))?.state === "passed")
    .map((test) => ({ file: test.file, full_title: test.full_title, at_assertion: test.failure?.at_assertion === true, timed_out: test.failure?.timed_out === true, error: test.failure?.name ?? null }));
}

/** Verdict rules v1, R3: the fault run's only new failures are the runner's own time-outs, so the stage is run once more. */
export function needsTimeoutRepeat(original: StageObservation | undefined, fault: StageObservation | undefined): boolean {
  if (!original?.tests || !fault?.tests || runIssue(fault, true) !== null) return false;
  const news = newFailures(original.tests, fault.tests);
  return !news.some((test) => test.at_assertion) && news.some((test) => test.timed_out);
}

/** Each test id with how many times it was seen. */
function idCounts(tests: ObservedTest[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const test of tests) counts.set(idOf(test), (counts.get(idOf(test)) ?? 0) + 1);
  return counts;
}

function sameCounts(a: Map<string, number>, b: Map<string, number>): boolean {
  return a.size === b.size && [...a].every(([id, n]) => b.get(id) === n);
}

/** A test stage that cannot be read as a clean account of what ran, or null when it can. */
/** The process behind this stage did not end by itself (deadline reached, or stopped after its complete report). */
const didNotExit = (stage: StageObservation | undefined): boolean => stage?.timed_out === true || stage?.process_did_not_exit === true;

/**
 * `byReport` (a fault stage, verdict rules v1): a stage that reached its deadline is still judged by its signed
 * report when it has one; the checks below decide whether that report is complete.
 */
function runIssue(stage: StageObservation | undefined, byReport = false): string | null {
  if (!stage) return "stage_missing";
  if (stage.timed_out && !(byReport && stage.tests && stage.report !== null)) return "timeout";
  if (stage.output_problems.some((problem) => problem.startsWith(REPORT_TAMPERED))) return REPORT_TAMPERED;
  const t = stage.tests;
  if (!t || stage.report === null) return "runner_error";
  if (t.hook_failures > 0) return "hook_failure";
  // The reporter's entries and the runner's own totals must tell the same story.
  const totals = t.runner_totals;
  if (!totals || totals.passes !== t.passed || totals.failures !== t.failed + t.hook_failures || totals.pending !== t.pending) return "runner_totals_mismatch";
  return null;
}

/**
 * Reach on a runner whose code is transformed before it runs (Vitest, Jest): the selected tests ran
 * on a copy of the original whose fault site writes a marker file. It counts only when that stage gave
 * the same clean account as the plain original; with no marker written, "not reached" needs a Node
 * that could have written one.
 */
function reachFromMarkedCopy(original: StageObservation | undefined, marked: StageObservation | undefined): ClassifyOutput["reached_by_selected_tests"] {
  if (!original?.tests || !marked?.tests || marked.fault_span_count === null || marked.fault_span_count === undefined) return "unknown";
  if (runIssue(marked) !== null || marked.exit_code !== 0 || marked.boundary.failures.length > 0 || !marked.stopped) return "unknown";
  const same = marked.tests.failed === 0 && marked.tests.passed === original.tests.passed && marked.tests.executed === original.tests.executed && marked.tests.pending === original.tests.pending;
  if (!same) return "unknown";
  if (marked.fault_span_count > 0) return "reached";
  const node = /^v(\d+)\.(\d+)\./.exec(String((marked.boundary.report as { node?: unknown } | null)?.node ?? ""));
  const canMark = node !== null && (Number(node[1]) > 22 || (Number(node[1]) === 22 && Number(node[2]) >= 3));
  return canMark ? "not_reached" : "unknown";
}

/** Computed from the stage files, in the order the pre-registration fixes (section G). */
export function classifyFaultRun(input: ClassifyInput): ClassifyOutput {
  const { stages } = input;
  const original = stages.original_selected ?? stages.original_suite;
  const witnessOriginal = stages.witness_original;
  const witnessRepeat = stages.witness_original_repeat;
  const witnessFault = stages.witness_fault;
  const unknownDifference = { status: "unknown" as const, original: witnessOriginal?.output ?? null, fault: witnessFault?.output ?? null };
  const reached: ClassifyOutput["reached_by_selected_tests"] =
    original?.fault_span_count === null || original?.fault_span_count === undefined ? reachFromMarkedCopy(original, stages.reach_marked) : original.fault_span_count > 0 ? "reached" : "not_reached";
  // Set at each place a finer verdict rule decides something the v2 classifier alone would not.
  let finerRule = false;
  const result = (classification: FaultClass, reason: string | null, extra: Partial<ClassifyOutput> = {}): ClassifyOutput => ({
    classification,
    scope: null,
    reason,
    caught_by: [],
    behavioral_difference: unknownDifference,
    reached_by_selected_tests: reached,
    ...extra,
    ...(finerRule ? { verdict_rules: VERDICT_RULES_VERSION } : {})
  });
  const ran = Object.values(stages).filter((stage): stage is StageObservation => stage !== undefined);
  // 1. blocked
  if (!input.checkout_unchanged) return result("blocked", "checkout_modified");
  if (ran.some((stage) => !stage.stopped)) return result("blocked", "container_not_stopped");
  if (ran.some((stage) => stage.boundary.failures.length > 0)) return result("blocked", "boundary_check_failed");
  // A build that did not finish: nothing after it in that copy ran, and nothing is claimed.
  const buildProblem = ran.flatMap((stage) => stage.output_problems).find((problem) => problem.startsWith("build_"));
  if (buildProblem) return result("blocked", buildProblem.startsWith(BUILD_TIMEOUT) ? BUILD_TIMEOUT : BUILD_FAILED);
  const wholeOnly = input.whole_suite_only === true;
  // Tests the repository itself skips are part of its recorded suite; a selected file may have none.
  const recordedSkipped = input.baseline_pending ?? 0;
  // A fault that is not a program is never run: say so, rather than that the tests did not run.
  if (!input.parses) return result("invalid_mutation", "does_not_parse");
  const originalIssue = runIssue(original);
  if (originalIssue === "stage_missing") return result("blocked", "original_not_run");
  if (originalIssue) return result("inconclusive", `original_${originalIssue}`);
  const o = original!.tests!;
  if (o.failed > 0 || original!.exit_code !== 0) return result("blocked", "red_baseline");
  if (o.executed === 0) return result("inconclusive", "no_tests_executed");
  const originalIds = idCounts(o.observed);
  if (wholeOnly) {
    // The whole suite is what ran: it must be the suite the fixture recorded, as for any whole-suite claim.
    if (input.baseline_passing === null || o.passed !== input.baseline_passing || o.pending !== recordedSkipped) return result("inconclusive", "full_suite_count_differs");
  } else {
    if ([...originalIds.values()].some((n) => n > 1)) return result("inconclusive", "duplicate_test_titles");
    // Every selected file ran at least one test, and nothing ran that was not selected.
    if (input.selected_files.some((file) => !o.observed.some((test) => test.file === file))) return result("inconclusive", "selected_file_not_run");
    if (o.observed.some((test) => !input.selected_files.includes(test.file))) return result("inconclusive", "unselected_test_ran");
  }
  // 2. invalid mutation
  if (!input.parses) return result("invalid_mutation", "does_not_parse");
  if (!stages.fault_syntax || stages.fault_syntax.exit_code !== 0) return result("invalid_mutation", "syntax_check_failed");
  // 3. does the fault matter for the oracle's input? The witness must answer, the same way twice on the original.
  const answered = (stage: StageObservation | undefined): boolean => stage !== undefined && !stage.timed_out && stage.exit_code === 0 && stage.output !== null;
  if (!answered(witnessOriginal) || !answered(witnessRepeat)) return result("inconclusive", "witness_failed");
  if (canonicalJson(witnessOriginal!.output) !== canonicalJson(witnessRepeat!.output)) return result("inconclusive", "witness_not_deterministic");
  if (!answered(witnessFault)) return result("inconclusive", "witness_failed_on_fault");
  const same = canonicalJson(witnessFault!.output) === canonicalJson(witnessOriginal!.output);
  const difference = { status: same ? ("same" as const) : ("differs" as const), original: witnessOriginal!.output, fault: witnessFault!.output };
  if (same) return result("inconclusive", "no_behavioral_difference", { behavioral_difference: difference });
  // 4./5. the selected tests on the fault
  const fault = stages.fault_selected ?? stages.fault_suite;
  const faultIssue = runIssue(fault, true);
  if (faultIssue) return result("inconclusive", `fault_${faultIssue}`, { behavioral_difference: difference });
  // Judged by its report although its process did not end by itself: a finer rule from here on.
  if (didNotExit(fault)) finerRule = true;
  const f = fault!.tests!;
  if (wholeOnly && f.pending > recordedSkipped) return result("inconclusive", "full_suite_skipped_more", { behavioral_difference: difference });
  // Selected files: tests the repository itself skips are allowed when exactly the same ones are skipped on both
  // copies. One that ran on the original and is skipped on the fault did not run: no claim.
  const skippedIds = (tests: NonNullable<StageObservation["tests"]>): string => tests.observed.filter((test) => test.state === "pending").map(idOf).sort().join("\n");
  if (!wholeOnly && skippedIds(f) !== skippedIds(o)) return result("inconclusive", "selected_test_pending", { behavioral_difference: difference });
  if (!sameCounts(originalIds, idCounts(f.observed)) || f.executed !== o.executed) {
    return result("inconclusive", "test_set_differs", { behavioral_difference: difference });
  }
  const news = newFailures(o, f);
  const entry = (test: NewFailure): { file: string; full_title: string; at_assertion: boolean } => ({ file: test.file, full_title: test.full_title, at_assertion: test.at_assertion });
  const also = (tests: NewFailure[]): Partial<ClassifyOutput> => (tests.length > 0 ? { also_failed_off_assertion: tests.map((test) => ({ file: test.file, full_title: test.full_title, error: test.error })) } : {});
  const noExit: Partial<ClassifyOutput> = didNotExit(fault) ? { process_did_not_exit: true } : {};
  const atAssertion = news.filter((test) => test.at_assertion);
  const timedOut = news.filter((test) => !test.at_assertion && test.timed_out);
  const offAssertion = news.filter((test) => !test.at_assertion && !test.timed_out);
  const scopeNow = wholeOnly ? ("full_suite" as const) : ("selected" as const);
  // Each failing test is judged by itself: one that fails at its assertion catches the fault, whatever else failed.
  if (atAssertion.length > 0) {
    if (atAssertion.length < news.length) finerRule = true;
    return result("caught_by_existing", null, { scope: scopeNow, caught_by: atAssertion.map(entry), behavioral_difference: difference, ...also([...timedOut, ...offAssertion]), ...noExit });
  }
  // The runner's own time-out on a test the original passes counts when a second run times out the same test.
  if (timedOut.length > 0) {
    finerRule = true;
    const repeat = stages.fault_selected_repeat ?? stages.fault_suite_repeat;
    const again = new Set<string>();
    if (repeat && runIssue(repeat, true) === null && sameCounts(originalIds, idCounts(repeat.tests!.observed))) {
      for (const test of repeat.tests!.observed) if (test.state === "failed" && test.failure?.timed_out === true) again.add(idOf(test));
    }
    const repeated = timedOut.filter((test) => again.has(`${test.file}\u0000${test.full_title}`));
    if (repeated.length === 0) return result("inconclusive", "fault_timeout_not_repeated", { caught_by: news.map(entry), behavioral_difference: difference, ...noExit });
    return result("caught_by_existing", null, {
      scope: scopeNow,
      caught_by: repeated.map((test) => ({ ...entry(test), how: "timed_out" as const })),
      behavioral_difference: difference,
      ...also([...timedOut.filter((test) => !repeated.includes(test)), ...offAssertion]),
      ...noExit
    });
  }
  if (offAssertion.length > 0) return result("inconclusive", "failed_off_assertion", { caught_by: news.map(entry), behavioral_difference: difference, ...noExit });
  // A process that did not end by itself can show a fault caught, never a fault missed.
  if (didNotExit(fault)) return result("inconclusive", "fault_process_did_not_exit", { behavioral_difference: difference, process_did_not_exit: true });
  if (f.failed > 0 || f.passed !== o.executed || fault!.exit_code !== 0) return result("inconclusive", "fault_runner_error", { behavioral_difference: difference });
  // Every selected test passed on the fault. The whole suite widens the claim only when it ran cleanly on both
  // copies, matched the fixture's recorded count, and contained the selected tests.
  // With no selected file, the run that just passed on the fault was the whole suite.
  if (wholeOnly) return result("survived_unverified", null, { scope: "full_suite", behavioral_difference: difference });
  const survived = (reason: string | null): ClassifyOutput => result("survived_unverified", reason, { scope: "selected", behavioral_difference: difference });
  if (!input.full_suite_requested) return survived(null);
  const fullOriginal = stages.original_full_suite;
  const fullFault = stages.fault_full_suite;
  if (runIssue(fullOriginal) || runIssue(fullFault, true)) return survived("full_suite_inconclusive");
  if (didNotExit(fullFault)) finerRule = true;
  const fo = fullOriginal!.tests!;
  const ff = fullFault!.tests!;
  if (fo.failed > 0 || fullOriginal!.exit_code !== 0) return survived("full_suite_red_on_original");
  if (input.baseline_passing === null || fo.passed !== input.baseline_passing || fo.pending !== recordedSkipped) return survived("full_suite_count_differs");
  // A fault run that skips more tests than the fixture records is not the recorded suite: no whole-suite claim.
  if (ff.pending > recordedSkipped) return survived("full_suite_skipped_more");
  const fullOriginalIds = idCounts(fo.observed);
  if (!sameCounts(fullOriginalIds, idCounts(ff.observed))) return survived("full_suite_test_set_differs");
  if ([...originalIds.keys()].some((id) => !fullOriginalIds.has(id))) return survived("full_suite_lacks_selected");
  const fullNews = newFailures(fo, ff);
  if (fullNews.length > 0) {
    // The same per-test rule: a whole-suite test that fails at its assertion catches the fault. Time-outs alone do not widen.
    const fullAt = fullNews.filter((test) => test.at_assertion);
    if (fullAt.length > 0) {
      if (fullAt.length < fullNews.length) finerRule = true;
      return result("caught_by_existing", "caught_outside_selection", { scope: "full_suite", caught_by: fullAt.map(entry), behavioral_difference: difference, ...also(fullNews.filter((test) => !test.at_assertion)), ...(didNotExit(fullFault) ? { process_did_not_exit: true as const } : {}) });
    }
    return survived("full_suite_failed_off_assertion");
  }
  if (didNotExit(fullFault) || ff.failed > 0 || fullFault!.exit_code !== 0 || ff.passed !== input.baseline_passing) return survived("full_suite_inconclusive");
  return result("survived_unverified", null, { scope: "full_suite", behavioral_difference: difference });
}

const REASON_WORDS: Record<string, string> = {
  checkout_modified: "the checkout changed during the run",
  build_failed: "the repository's build did not finish in a copy, so its tests were not run",
  build_timeout: "the repository's build ran past its time limit in a copy and was stopped",
  full_suite_skipped_more: "more tests were skipped on the fault than the fixture records for the suite",
  container_not_stopped: "a container could not be confirmed stopped after its deadline",
  boundary_check_failed: "the container boundary check failed",
  original_not_run: "the selected tests did not run on the original",
  original_timeout: "the selected tests timed out on the original",
  original_runner_error: "the test runner gave no report on the original",
  original_hook_failure: "a setup hook failed on the original",
  original_runner_totals_mismatch: "the runner's totals disagree with its report on the original",
  red_baseline: "the selected tests do not all pass on the original",
  no_tests_executed: "no selected test ran",
  selected_test_pending: "a selected test that ran on the original was skipped on the fault",
  duplicate_test_titles: "two selected tests have the same name, so they cannot be told apart",
  selected_file_not_run: "a selected file ran no test",
  unselected_test_ran: "a test that was not selected ran",
  does_not_parse: "the faulty file does not parse",
  syntax_check_failed: "the faulty file failed Node's syntax check",
  witness_failed: "the witness did not run cleanly on the original",
  witness_not_deterministic: "the witness gave two different answers on the original",
  witness_failed_on_fault: "the witness did not answer on the faulty copy",
  no_behavioral_difference: "the witness shows the same result with and without the fault",
  fault_timeout: "the selected tests timed out on the fault",
  fault_runner_error: "the test runner did not give a clean account on the fault",
  fault_hook_failure: "a setup hook failed on the fault",
  fault_runner_totals_mismatch: "the runner's totals disagree with its report on the fault",
  test_set_differs: "a different set of tests ran on the fault",
  failed_off_assertion: "a selected test failed on the fault, but not at an assertion",
  fault_timeout_not_repeated: "a test timed out on the fault, but did not time out again on a second run",
  fault_process_did_not_exit: "the tests passed on the fault, but the test process did not end by itself, so the run is not counted as a miss"
};

/** The one sentence shown to people. It names the function the change touched; it never says the change caused the gap. */
export function statementFor(
  out: ClassifyOutput,
  ctx: { symbolName: string; changedBy: string; operatorDescription: string; line: number; selectedCount: number; selectedSkipped?: number; fullCount: number | null; fullSkipped?: number; assisted: boolean }
): string {
  const where = `in ${ctx.symbolName}, which ${ctx.changedBy} changed (${ctx.operatorDescription}, line ${ctx.line})`;
  let sentence: string;
  if (out.classification === "survived_unverified" && out.scope === "full_suite") {
    // A suite with tests the repository itself skips says both counts, as the fixture records them.
    const counts = (ctx.fullSkipped ?? 0) > 0 ? `${ctx.fullCount ?? "?"} run, ${ctx.fullSkipped} skipped, as recorded in the fixture` : `${ctx.fullCount ?? "?"} tests`;
    sentence = `The whole existing suite (${counts}) passed with a valid fault ${where}: the suite missed it.`;
  } else if (out.classification === "survived_unverified") {
    // Tests the repository itself skips in the selected files are said, so the count is of what ran.
    const selected = (ctx.selectedSkipped ?? 0) > 0 ? `The ${ctx.selectedCount} selected tests that ran (${ctx.selectedSkipped} more ${ctx.selectedSkipped === 1 ? "is" : "are"} skipped by the repository itself)` : `The ${ctx.selectedCount} selected tests`;
    sentence = `${selected} passed with a valid fault ${where}: the selected tests missed it. The rest of the suite was not shown to miss it.`;
  } else if (out.classification === "caught_by_existing") {
    const first = out.caught_by[0];
    const how = first?.how === "timed_out" ? "timed out on the fault, twice, and passes on the original" : "failed at its assertion";
    sentence = `The existing tests caught a fault ${where}: "${first?.full_title ?? "a test"}" ${how}${out.scope === "full_suite" ? " (outside the selected files)" : ""}.`;
    // Only when something else also failed, or the process had to be stopped: say the numbers.
    const more = out.also_failed_off_assertion?.length ?? 0;
    if (more > 0) sentence += ` ${out.caught_by.length} ${out.caught_by.length === 1 ? "test" : "tests"} ${first?.how === "timed_out" ? "timed out twice" : "failed at an assertion"}; ${more} more failed and ${more === 1 ? "is" : "are"} not counted.`;
    if (out.process_did_not_exit) sentence += " The test process did not end by itself and was stopped.";
  } else if (out.classification === "invalid_mutation") {
    sentence = `No claim: the fault ${where} is not a valid change (${REASON_WORDS[out.reason ?? ""] ?? out.reason}).`;
  } else {
    sentence = `No claim about the fault ${where}: ${REASON_WORDS[out.reason ?? ""] ?? out.reason}.`;
  }
  return ctx.assisted ? `${sentence} Assisted replay: this target and fault were known before the run (see the oracle).` : sentence;
}

/** What a result's sentence needs beyond the stage files. */
export interface StatementBasis {
  symbolName: string;
  changedBy: string;
  operatorDescription: string;
  line: number;
  assisted: boolean;
}

/**
 * classification.json, from a judged run. Pure: the same stage files, judgment and basis give the same bytes,
 * so a stored run can be judged again and compared.
 */
export function classificationRecord(parts: {
  out: ClassifyOutput;
  stages: Partial<Record<StageName, StageObservation>>;
  whole_suite_only: boolean;
  baseline_pending: number;
  statement: StatementBasis;
  run_id: string;
  fault_record_sha256: string;
  stage_refs: Classification["stages"];
}): Classification {
  const { out, stages } = parts;
  const originalRun = stages.original_selected ?? stages.original_suite;
  const skippedOn = (stage: StageObservation | undefined): Array<{ file: string; full_title: string }> => (stage?.tests?.observed ?? []).filter((test) => test.state === "pending").map((test) => ({ file: test.file, full_title: test.full_title }));
  // Every test the repository itself skips in the runs the result rests on, named once.
  const skippedTests = [...new Map([...skippedOn(originalRun), ...skippedOn(stages.original_full_suite)].map((test) => [`${test.file}\u0000${test.full_title}`, test])).values()];
  const ctx = {
    ...parts.statement,
    selectedCount: originalRun?.tests?.executed ?? 0,
    fullCount: (parts.whole_suite_only ? stages.fault_suite : stages.fault_full_suite)?.tests?.executed ?? null,
    fullSkipped: parts.baseline_pending,
    selectedSkipped: parts.whole_suite_only ? 0 : skippedOn(stages.original_selected).length
  };
  const builds = (Object.values(stages) as StageObservation[]).filter((stage) => stage.stage.startsWith("build_")).map((stage) => ({ stage: stage.stage, duration_ms: stage.duration_ms, exit_code: stage.exit_code, timed_out: stage.timed_out }));
  return {
    ...(builds.length > 0 ? { builds } : {}),
    ...(skippedTests.length > 0 ? { skipped_tests: skippedTests } : {}),
    version: CLASSIFICATION_VERSION,
    classifier_version: FAULT_CLASSIFIER_VERSION,
    ...(out.verdict_rules ? { verdict_rules: out.verdict_rules } : {}),
    run_id: parts.run_id,
    fault_record_sha256: parts.fault_record_sha256,
    classification: out.classification,
    scope: out.scope,
    reason: out.reason,
    statement: statementFor(out, ctx),
    assisted: parts.statement.assisted,
    reached_by_selected_tests: out.reached_by_selected_tests,
    behavioral_difference: out.behavioral_difference,
    caught_by: out.caught_by,
    ...(out.also_failed_off_assertion ? { also_failed_off_assertion: out.also_failed_off_assertion } : {}),
    ...(out.process_did_not_exit ? { process_did_not_exit: true as const } : {}),
    stages: parts.stage_refs
  };
}

// ── the operation ────────────────────────────────────────────────────────────────

function fileRef(runDir: string, rel: string, bytes: Buffer): FileRef {
  writeFileAtomic(join(runDir, rel), bytes);
  return { path: rel, sha256: sha256Hex(bytes), bytes: bytes.length };
}

function lastJsonLine(stdout: string): unknown {
  const line = stdout.trim().split("\n").pop()?.trim();
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Every file under `dir` with its sha256, `/`-separated, except the folders named. */
export function treeHashes(dir: string, skip: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const childRel = rel ? `${rel}/${name}` : name;
      if (skip.has(childRel)) continue;
      const child = join(abs, name);
      const st = lstatSync(child);
      if (st.isDirectory()) walk(child, childRel);
      else out.set(childRel, st.isFile() ? sha256Hex(readFileSync(child)) : `<${st.isSymbolicLink() ? "link" : "special"}>`);
    }
  };
  walk(dir, "");
  return out;
}

export function trackedStatus(root: string): string | null {
  try {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", root, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

export function realInside(root: string, abs: string): boolean {
  const rel = relative(realpathSync(root), realpathSync(abs));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function opProbeFault(root: string, opts: ProbeFaultOptions, deps: ProbeFaultDeps): ProbeFaultResult {
  // ── checks that need no copy and no run ──
  const record = opts.target_record as TargetRecord;
  if (typeof record !== "object" || record === null || record.version !== TARGET_RECORD_VERSION || typeof record.identity?.symbol_id !== "string") {
    throw new ProofRefusalError("stale_record", `not a target record of version ${TARGET_RECORD_VERSION}.`);
  }
  const spec = opts.fault_edit ? null : parseFaultSpec(opts.fault);
  if (!opts.fault_edit && !spec) throw new ProbeFaultRefusal("invalid_fault_spec", `--fault must be <operator>@<byte>, operator one of ${Object.keys(FAULT_OPERATORS).join(", ")}.`);
  const paths = workspacePaths(root);
  const graph = loadGraph(paths.graphPath);
  const target = resolveTargetSymbol(graph, record.identity.symbol_id);
  if (!target || target !== record.identity.symbol_id) throw new ProofRefusalError("stale_record", `the graph has no symbol ${record.identity.symbol_id}.`);
  if (targetLanguage(target) !== "typescript") throw new ProbeFaultRefusal("unsupported_route", "probe-fault supports JavaScript and TypeScript targets only.");
  const { sourceRoot, symbolTarget, tsjs } = proofPreflight(root, { target_record: record, source: opts.source }, graph, target, "typescript");
  const bound = tsjs?.bound;
  if (!tsjs || !bound) throw new ProbeFaultRefusal("unsupported_route", `${target} has no exact position the proof script can change (it was refused before this point); an exact fault needs one.`);
  const fileBytes = readFileSync(tsjs.targetAbs);
  const ownEdit = opts.fault_edit ? editForTarget(opts.fault_edit, bound.location) : null;
  if (ownEdit && !ownEdit.ok) throw new ProofRefusalError("edit_mismatch", ownEdit.message);
  const planned = ownEdit?.ok ? planEdit(fileBytes, bound.target, record.identity.file, ownEdit.edit) : planFault(fileBytes, bound.target, record.identity.file, spec!.operator, spec!.offset);
  if (!planned.ok) {
    if (planned.refused === "not_parsable") throw new ProbeFaultRefusal("unsupported_route", planned.message);
    throw new ProofRefusalError(planned.refused, planned.message);
  }
  const plan: FaultPlan = planned.plan;
  // An edit that no text control can be made for could never finish the chain, so it does not start it.
  if (plan.operator === EDIT_OPERATOR.id && plan.parses && !textControls(record.identity.file, fileBytes, plan.mutated, plan)) {
    throw new ProofRefusalError("edit_no_control", "no expression holds this edit that a text control can be written for, so a new test for it could never be verified.");
  }
  const operatorDescription = plan.operator === EDIT_OPERATOR.id ? EDIT_OPERATOR.description : FAULT_OPERATORS[plan.operator].description;

  const oracleCheck = checkOracle(opts.oracle);
  if (!oracleCheck.ok) throw new ProbeFaultRefusal("oracle_invalid", oracleCheck.message);
  const oracle: Oracle = oracleCheck.oracle;
  const recordSha = recordSha256(record);
  // The approval holds for this function's exact bytes, wherever it ranks now.
  const approved = oracle.symbol_id === record.identity.symbol_id ? approvalMatch(record, oracle.target_record_sha256) : null;
  if (!approved) {
    throw new ProbeFaultRefusal("oracle_mismatch", `the oracle is for another target, or for other bytes of this function (record sha256 ${oracle.target_record_sha256}, this record is ${recordSha}).`);
  }
  if (sha256Hex(opts.witness_bytes) !== oracle.witness.sha256) throw new ProbeFaultRefusal("witness_mismatch", "the witness script is not the one the oracle names (sha256 differs).");
  // A fault is judged against an expected behavior a person approved. A proposed one runs only when asked
  // for by name, and the run says so (run profile here; the receipt carries the oracle's approval as is).
  if (oracle.approval.status !== "approved" && opts.allow_proposed_oracle !== true) {
    throw new ProbeFaultRefusal(
      "oracle_not_approved",
      "the expected behavior is only proposed: a person has to approve it (approval.status approved, with by, at and where) before a fault is judged against it. To run it anyway, pass --allow-proposed-oracle; the run is then recorded as judged against an unapproved expected behavior."
    );
  }

  const fixture = readFixture(opts.fixture_bytes);
  if (fixture.mergedSha !== record.identity.merged_commit) {
    throw new ProbeFaultRefusal("fixture_mismatch", `the fixture is frozen at ${fixture.mergedSha}; the record was made at ${record.identity.merged_commit}.`);
  }
  if (opts.full_suite && fixture.baselinePassing === null) {
    throw new ProbeFaultRefusal("fixture_invalid", "--full-suite needs the fixture's recorded baseline.passing count, to tell a whole suite from part of one.");
  }

  const tests = [...new Set(opts.tests.map((test) => test.trim()).filter(Boolean))].map((test) => {
    const invalid = (detail: string): never => {
      throw new ProbeFaultRefusal("tests_invalid", detail);
    };
    if (!insideRepoPath(test)) invalid(`${test} is not a path inside the source root.`);
    let abs = "";
    try {
      abs = resolveContained(sourceRoot, test);
    } catch {
      invalid(`${test} is outside the source root.`);
    }
    if (!existsSync(abs) || !lstatSync(abs).isFile()) invalid(`${test} is not a regular file in the source root (a symbolic link is not taken).`);
    if (!realInside(sourceRoot, abs)) invalid(`${test} leads outside the source root.`);
    const rel = toWorkspaceRel(sourceRoot, abs);
    if (rel === symbolTarget.file) invalid(`${test} is the target file, not a test.`);
    return { path: rel, sha256: sha256Hex(readFileSync(abs)) };
  });
  // With --full-suite, no selected file is needed: the whole suite is run on each copy, and the claim is about the whole suite.
  const wholeSuiteOnly = tests.length === 0 && opts.full_suite === true;
  if (tests.length === 0 && !wholeSuiteOnly) throw new ProbeFaultRefusal("tests_invalid", "name at least one selected test file, or pass --full-suite to run the whole suite alone.");

  // The installed dependencies: a real folder of the checkout, never a link to somewhere else on this machine.
  const nodeModules = join(sourceRoot, "node_modules");
  if (!existsSync(nodeModules) || !lstatSync(nodeModules).isDirectory() || !realInside(sourceRoot, nodeModules)) {
    throw new ProbeFaultRefusal("not_installed", `${sourceRoot} has no node_modules folder of its own: install the fixture first (inside the boundary).`);
  }
  const installed = installedRunner(sourceRoot, fixture.runner, fixture.node);
  if ("problem" in installed) throw new ProbeFaultRefusal("not_installed", installed.problem);
  const runnerVersion = installed.version;
  const statusBefore = trackedStatus(sourceRoot);

  // ── the run folder: inputs and the fault, before any copy or run ──
  const runId = (deps.runId ?? newRunId)();
  const runDir = join(paths.dir, "proof-runs", runId);
  if (existsSync(runDir)) throw new Error(`${runDir} already exists.`);
  mkdirSync(runDir, { recursive: true });
  writeFileAtomic(join(runDir, "target-record.json"), recordBytes(record));
  writeFileAtomic(join(runDir, "oracle.json"), recordBytes(oracle));
  writeFileAtomic(join(runDir, WITNESS_STORED), opts.witness_bytes);
  writeFileAtomic(join(runDir, "fixture-manifest.json"), opts.fixture_bytes);
  const faultRecord = faultRecordOf(plan, {
    // The record the expected behavior was approved on: a change of rank alone leaves the fault the same fault.
    target_record_sha256: oracle.target_record_sha256,
    oracle_sha256: recordSha256(oracle),
    symbol_id: record.identity.symbol_id,
    file: record.identity.file,
    file_sha256: bound.target.file_sha256,
    function_sha256: bound.target.function_sha256,
    rationale: opts.rationale?.trim() || `${operatorDescription}, inside ${record.identity.name}, in the computation the oracle's expected result depends on.`
  });
  writeFileAtomic(join(runDir, "diagnostic-fault.patch"), plan.diff);
  writeFileAtomic(join(runDir, "fault-record.json"), recordBytes(faultRecord));
  const faultRecordSha = recordSha256(faultRecord);

  const selectedArgv = testArgv(fixture.runner, wholeSuiteOnly ? null : tests.map((test) => test.path), runnerVersion);
  // With no selected file the run above is the whole suite already; it is not run a second time.
  const fullArgv = opts.full_suite && !wholeSuiteOnly ? testArgv(fixture.runner, null, runnerVersion) : null;
  const deadlineMs = Math.min(deps.stageDeadlineMs ?? DEFAULT_STAGE_DEADLINE_MS, fixture.shape.deadlineSeconds * 1000);
  const build = stageBuildOf(fixture, sourceRoot, deadlineMs);
  const changedBy = fixture.prNumber !== null ? `PR #${fixture.prNumber}` : `the change ${record.selection.base_commit.slice(0, 12)}..${record.identity.merged_commit.slice(0, 12)}`;
  const statementCtx = {
    symbolName: record.identity.name,
    changedBy,
    operatorDescription: `${plan.original_text}${plan.replacement_text ? ` → ${plan.replacement_text}` : " removed"}`,
    line: plan.site.lines.start,
    assisted: oracle.assisted.flag
  };
  const stages: Partial<Record<StageName, StageObservation>> = {};
  const stageRefs: Classification["stages"] = [];
  const checkoutUnchanged = (): boolean =>
    sha256Hex(readFileSync(tsjs.targetAbs)) === bound.target.file_sha256 &&
    tests.every((test) => existsSync(join(sourceRoot, test.path)) && sha256Hex(readFileSync(join(sourceRoot, test.path))) === test.sha256) &&
    trackedStatus(sourceRoot) === statusBefore;

  const finish = (parses: boolean): ProbeFaultResult => {
    const out = classifyFaultRun({
      stages,
      parses,
      full_suite_requested: Boolean(opts.full_suite),
      checkout_unchanged: checkoutUnchanged(),
      selected_files: tests.map((test) => test.path),
      ...(wholeSuiteOnly ? { whole_suite_only: true } : {}),
      baseline_passing: fixture.baselinePassing,
      baseline_pending: fixture.baselinePending
    });
    const classification = classificationRecord({
      out,
      stages,
      whole_suite_only: wholeSuiteOnly,
      baseline_pending: fixture.baselinePending,
      statement: statementCtx,
      run_id: runId,
      fault_record_sha256: faultRecordSha,
      stage_refs: stageRefs
    });
    writeFileAtomic(join(runDir, "classification.json"), recordBytes(classification));
    writeRunManifest(runDir, runId, ORANGEPRO_VERSION);
    return { run_id: runId, run_dir: toWorkspaceRel(root, runDir), fault_record: faultRecord, classification };
  };

  if (!plan.parses) return finish(false);

  // ── the two copies, made by the proof script from the commit's own files ──
  const tmp = mkdtempSync(join(tmpdir(), "opro-probe-fault-"));
  try {
    const copyRoots = prepareFaultCopies({
      runner: deps.dynamicProofRunner ?? defaultDynamicProofRunner,
      sourceRoot,
      targetRel: symbolTarget.file,
      method: symbolTarget.method,
      targetAbs: tsjs.targetAbs,
      bound,
      plan,
      tmp,
      mustHold: tests
    });
    // Mocha runs the files as they are, so V8 coverage of the original names the fault's bytes. Vitest and
    // Jest transform a file before it runs: there a marked copy of the original says whether the site ran.
    // With a build, the tests may run built files, which coverage of the source file does not see: the marked copy is built like any other.
    const byCoverage = fixture.runner.name === "mocha" && !build;
    if (!byCoverage) {
      const marked = reachMarkedBytes(symbolTarget.file, fileBytes, plan.site.bytes.start, plan.site.bytes.end);
      if (marked) {
        copyRoots.marked = join(tmp, "copy-marked");
        cpSync(copyRoots.original, copyRoots.marked, { recursive: true });
        writeFileSync(join(copyRoots.marked, symbolTarget.file), marked);
      }
    }
    const mountsFor = makeMountsFor(copyRoots, realpathSync(nodeModules), join(runDir, WITNESS_STORED), fixture.runner);
    const reportEnv = REPORT_ENV;
    const coverageEnv: Record<string, string> = byCoverage ? { NODE_V8_COVERAGE: `${WORK_OUT}/coverage` } : {};

    const profile: RunProfile = {
      version: RUN_PROFILE_VERSION,
      run_id: runId,
      tool: { name: "@orangepro/orangepro-mcp", version: ORANGEPRO_VERSION, build_sha256: checkBuild().build_sha256 },
      ...(opts.addon ? { addon: opts.addon } : {}),
      ...(opts.candidates ? { candidates: opts.candidates } : {}),
      ...(opts.supplied_approval
        ? {
            supplied_approval: {
              via: opts.supplied_approval.via,
              by: oracle.approval.by ?? "",
              at: oracle.approval.at ?? "",
              where: oracle.approval.where ?? "",
              oracle_sha256: sha256Hex(recordBytes(oracle)),
              witness_sha256: sha256Hex(opts.witness_bytes)
            }
          }
        : {}),
      ...(oracle.drafted_by
        ? { oracle_draft: { by: oracle.drafted_by.name, version: oracle.drafted_by.version, draft_sha256: oracle.drafted_by.draft_sha256, unchanged_since_draft: oracleDraftSha256(oracle) === oracle.drafted_by.draft_sha256 } }
        : {}),
      fixture_manifest_sha256: sha256Hex(opts.fixture_bytes),
      source_pr: fixture.prNumber,
      merged_commit: record.identity.merged_commit,
      target_record_sha256: recordSha,
      // Only a run whose rank moved since the approval carries this, so any other profile keeps its bytes.
      ...(approved.rank_at_approval !== approved.current_rank
        ? { approval_binding: { approved_record_sha256: oracle.target_record_sha256, rank_at_approval: approved.rank_at_approval, current_rank: approved.current_rank } }
        : {}),
      oracle_sha256: recordSha256(oracle),
      fault_record_sha256: faultRecordSha,
      witness_sha256: oracle.witness.sha256,
      selected_tests: tests,
      selected_argv: selectedArgv,
      full_suite_argv: fullArgv,
      runner: { name: fixture.runner.name, version: runnerVersion },
      container: containerProfile(fixture, mountsFor, { ...reportEnv, ...coverageEnv }),
      limits: { stage_deadline_ms: deadlineMs, ...(build ? { build_deadline_ms: build.deadlineMs } : {}) },
      ...(build ? { build: { fixture_command: build.fixture_command, argv: build.argv } } : {}),
      // Only an unapproved run carries this, so an approved run's profile keeps its bytes.
      ...(oracle.approval.status !== "approved" ? { oracle_status: { approval: oracle.approval.status, allowed_by: "--allow-proposed-oracle" as const } } : {})
    };
    writeFileAtomic(join(runDir, "run-profile.json"), recordBytes(profile));
    const runner = createStageRunner({
      runDir,
      runId,
      profileSha: recordSha256(profile),
      faultRecordSha,
      fixture,
      deadlineMs,
      tmp,
      copyRoots,
      mountsFor,
      targetRel: symbolTarget.file,
      faultSpan: plan.site.bytes,
      executor: deps.container ?? dockerExecutor(),
      clock: deps.clock,
      stages,
      stageRefs,
      build
    });
    const { runStage, held } = runner;

    const original = runStage(wholeSuiteOnly ? "original_suite" : "original_selected", "original", selectedArgv, { ...reportEnv, ...coverageEnv }, byCoverage ? fileBytes : undefined);
    if (!held(original) || original.timed_out || !original.tests || original.tests.failed > 0 || original.tests.hook_failures > 0 || original.exit_code !== 0 || original.tests.executed === 0 || (wholeSuiteOnly && original.tests.pending !== fixture.baselinePending)) {
      return finish(true);
    }
    if (copyRoots.marked && !held(runStage("reach_marked", "marked", selectedArgv, { ...reportEnv, [REACH_MARK_ENV]: `${WORK_OUT}/${REACH_MARK_FILE}` }, undefined, false, true))) return finish(true);
    const syntax = runStage("fault_syntax", "mutant", syntaxArgv(fixture.runner, symbolTarget.file.split(sep).join("/")), {});
    if (!held(syntax) || syntax.exit_code !== 0) return finish(true);
    for (const [stage, copy] of [["witness_original", "original"], ["witness_original_repeat", "original"], ["witness_fault", "mutant"]] as const) {
      if (!held(runStage(stage, copy, witnessArgv(fixture.runner), {}))) return finish(true);
    }
    const faultRun = runStage(wholeSuiteOnly ? "fault_suite" : "fault_selected", "mutant", selectedArgv, reportEnv);
    if (!held(faultRun)) return finish(true);
    // Only the runner's own time-outs failed: the same stage once more, to see whether they repeat.
    if (needsTimeoutRepeat(original, faultRun) && !held(runStage(wholeSuiteOnly ? "fault_suite_repeat" : "fault_selected_repeat", "mutant", selectedArgv, reportEnv))) return finish(true);
    if (fullArgv) {
      if (held(runStage("original_full_suite", "original", fullArgv, reportEnv))) runStage("fault_full_suite", "mutant", fullArgv, reportEnv);
    }
    return finish(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── shared with verify-test (A3): the copies, the mounts and one stage ───────────

export type CopyRoots = { original: string; mutant: string; marked?: string; /** The checkout's other node_modules folders (workspace packages), mounted at their own places. */ workspace?: Array<{ rel: string; real: string }>; /** A folder of package-manager commands the install stage kept, for stages to run by name. */ bin?: string };
/** The marker a `reach_marked` stage looks for in its output folder. */
const REACH_MARK_FILE = "reach-mark";
/** How long a test process may stay alive after its complete report before the stage is stopped. */
export const STOP_AFTER_REPORT_MS = 10_000;

/**
 * The original and the faulty copy, made by the proof script from the commit's own files
 * under `<tmp>/copies`, and checked: the target file holds the expected bytes in each, the
 * two copies differ in nothing else, and each file in `mustHold` is there with the checkout's bytes.
 */
export function prepareFaultCopies(args: {
  runner: DynamicProofRunner;
  sourceRoot: string;
  targetRel: string;
  method: string;
  targetAbs: string;
  bound: NonNullable<NonNullable<ReturnType<typeof proofPreflight>["tsjs"]>["bound"]>;
  plan: FaultPlan;
  tmp: string;
  mustHold: Array<{ path: string; sha256: string }>;
}): CopyRoots {
  const { bound, plan } = args;
  const copiesDir = join(args.tmp, "copies");
  mkdirSync(copiesDir);
  const spikeArgs = [
    "--root",
    args.sourceRoot,
    "--target",
    args.targetRel,
    "--method",
    args.method,
    "--prepare",
    copiesDir,
    "--json",
    ...bound.args,
    // An operator's edit is one of the proof script's own token changes; an edit given as text is allowed by the hash of the file it produces.
    ...locationEditArgs({
      start: plan.site.bytes.start,
      end: plan.site.bytes.end,
      original_sha256: plan.original_site_sha256,
      replacement: plan.replacement_text,
      ...(plan.operator === EDIT_OPERATOR.id ? { planned_sha256: plan.mutated_file_sha256 } : {})
    })
  ];
  const prepared = runBoundSpike(args.runner, spikeArgs, args.sourceRoot, args.targetAbs, args.targetRel, bound.target.file_sha256, plan.site.bytes)
    .oracle as unknown as { status?: string; bound?: { mutatedSha256?: string }; copies?: { original?: { root?: string }; mutant?: { root?: string } } };
  if (prepared.status !== "prepared" || prepared.bound?.mutatedSha256 !== plan.mutated_file_sha256) {
    throw new ProbeFaultRefusal("prepare_failed", "the proof script did not prepare the copies with the planned fault.");
  }
  const copyRoots: CopyRoots = { original: prepared.copies?.original?.root ?? "", mutant: prepared.copies?.mutant?.root ?? "" };
  for (const copy of [copyRoots.original, copyRoots.mutant]) {
    if (!copy || !existsSync(copy) || relative(copiesDir, copy).startsWith("..") || isAbsolute(relative(copiesDir, copy))) {
      throw new ProbeFaultRefusal("prepare_failed", "the proof script did not put both copies inside the folder it was given.");
    }
  }
  // The two copies differ in the target file and nothing else, and both hold the named files as the checkout has them.
  const originalTree = treeHashes(copyRoots.original, new Set());
  const mutantTree = treeHashes(copyRoots.mutant, new Set());
  const targetPath = args.targetRel.split(sep).join("/");
  if (originalTree.get(targetPath) !== bound.target.file_sha256 || mutantTree.get(targetPath) !== plan.mutated_file_sha256) {
    throw new ProbeFaultRefusal("prepare_failed", "a prepared copy does not hold the expected bytes of the target file.");
  }
  const otherDiffers = originalTree.size !== mutantTree.size || [...originalTree].some(([path, hash]) => path !== targetPath && mutantTree.get(path) !== hash);
  if (otherDiffers) throw new ProbeFaultRefusal("prepare_failed", "the two copies differ in more than the target file.");
  for (const file of args.mustHold) {
    if (originalTree.get(file.path.split(sep).join("/")) !== file.sha256) {
      throw new ProbeFaultRefusal("tests_invalid", `${file.path} is not in the commit as it is in the checkout (missing, changed since the commit, or a symbolic link).`);
    }
  }
  // Mount points for the installed dependencies: the copies never contain them. A workspace package's own
  // node_modules is mounted at its own place; like the root's, it must be a folder of this checkout.
  const workspace: Array<{ rel: string; real: string }> = [];
  for (const rel of workspaceNodeModules(args.sourceRoot)) {
    const abs = join(args.sourceRoot, rel);
    if (!lstatSync(abs).isDirectory() || !realInside(args.sourceRoot, abs)) {
      throw new ProbeFaultRefusal("not_installed", `${rel} is not a folder of this checkout (a link to somewhere else is not mounted): install the fixture inside the boundary.`);
    }
    workspace.push({ rel, real: realpathSync(abs) });
  }
  for (const copy of [copyRoots.original, copyRoots.mutant]) {
    mkdirSync(join(copy, "node_modules"), { recursive: true });
    for (const entry of workspace) mkdirSync(join(copy, entry.rel), { recursive: true });
  }
  if (workspace.length > 0) copyRoots.workspace = workspace;
  // The manager the install stage kept (pnpm, yarn): a build or a test may call it by name, with no network.
  const kept = keptManagerCommands(args.sourceRoot);
  if (kept.length > 0) {
    const bin = join(args.tmp, "opro-bin");
    mkdirSync(bin);
    for (const command of kept) {
      writeFileSync(join(bin, command.name), command.script);
      chmodSync(join(bin, command.name), 0o755);
    }
    copyRoots.bin = bin;
  }
  return copyRoots;
}

/** The mounts of every stage: a copy, the installed dependencies, a fresh output folder, the reporter, and the witness when there is one. */
export function makeMountsFor(copyRoots: CopyRoots, nodeModulesReal: string, witnessFile: string | null, plan: RunnerPlan): (copy: "original" | "mutant" | "marked", out: string) => ContainerMount[] {
  return (copy, out) => [
    { source: copyRoots[copy] ?? copyRoots.original, target: WORK_REPO, readonly: true, role: `<${copy}>` },
    { source: nodeModulesReal, target: `${WORK_REPO}/node_modules`, readonly: true, role: "<node_modules>" },
    ...(copyRoots.workspace ?? []).map((entry) => ({ source: entry.real, target: `${WORK_REPO}/${entry.rel}`, readonly: true, role: `<node_modules:${entry.rel}>` })),
    { source: out, target: WORK_OUT, readonly: false, role: "<out>" },
    ...runnerMounts(plan).map((mount) => ({ ...mount, readonly: true })),
    ...(copyRoots.bin ? [{ source: copyRoots.bin, target: OPRO_BIN_DIR, readonly: true, role: "<manager commands>" }] : []),
    ...(witnessFile ? [{ source: witnessFile, target: witnessTarget(plan), readonly: true, role: "<witness>" }] : [])
  ];
}

export function containerProfile(fixture: FixtureProfile, mountsFor: ReturnType<typeof makeMountsFor>, env: Record<string, string>): RunProfile["container"] {
  return {
    image: fixture.shape.image,
    platform: fixture.shape.platform,
    user: containerUser(),
    network: "none",
    read_only_root: true,
    capabilities: "none",
    memory: fixture.shape.memory,
    cpus: fixture.shape.cpus,
    processes: fixture.shape.processes,
    tmp_size: "2g",
    deadline_seconds: fixture.shape.deadlineSeconds,
    mounts: mountsFor("original", "<out>").map((mount) => ({ source: mount.role, target: mount.target, mode: mount.readonly ? "ro" : "rw" })),
    env_names: shapeEnvNames({ ...fixture.variables, ...env }),
    ...(Object.keys(fixture.variables).length > 0 ? { variables: fixture.variables } : {})
  };
}

export interface StageRunnerContext {
  runDir: string;
  runId: string;
  profileSha: string;
  faultRecordSha: string;
  fixture: FixtureProfile;
  deadlineMs: number;
  tmp: string;
  copyRoots: CopyRoots;
  mountsFor: ReturnType<typeof makeMountsFor>;
  targetRel: string;
  faultSpan: { start: number; end: number };
  executor: ContainerExecutor;
  clock: Clock;
  stages: Partial<Record<StageName, StageObservation>>;
  stageRefs: Classification["stages"];
  /** The repository's build: run in a copy before its first stage and again after each change to the target file there. */
  build?: { argv: string[]; deadlineMs: number } | null;
}

/** The output-problem prefixes of a stage that did not run because its copy's build did not finish. */
export const BUILD_FAILED = "build_failed";
export const BUILD_TIMEOUT = "build_timeout";

/** The build a fixture names, checked against the checkout, with its time limit. Null when it names none. */
export function stageBuildOf(fixture: FixtureProfile, sourceRoot: string, stageDeadlineMs: number): { fixture_command: string[]; argv: string[]; deadlineMs: number } | null {
  const plan = buildPlanOf(fixture.buildCommand, sourceRoot, (detail) => {
    throw new ProbeFaultRefusal("profile_option_not_allowed", detail);
  });
  if (!plan) return null;
  return { ...plan, deadlineMs: fixture.buildDeadlineSeconds !== null ? fixture.buildDeadlineSeconds * 1000 : stageDeadlineMs };
}

export function createStageRunner(ctx: StageRunnerContext): {
  runStage: (stage: StageName, copy: "original" | "mutant" | "marked", command: string[], env: Record<string, string>, coverageTarget?: Buffer, faultPresent?: boolean, reachMark?: boolean) => StageObservation;
  held: (stage: StageObservation) => boolean;
  copied: (from: string, to: string) => void;
} {
  const { runDir, runId, fixture, deadlineMs, tmp, copyRoots, mountsFor, executor } = ctx;
  /** One stage: the boundary probe in the stage's own shape, then, only if it holds, the stage's command. */
  // `faultPresent` says whether the target bytes in the copy hold the fault; by default, in the faulty copy only.
  // Which target bytes each copy folder was last built with. A copy made from a built one starts with its build.
  const builtWith = new Map<string, string>();
  const runStage = (stage: StageName, copy: "original" | "mutant" | "marked", command: string[], givenEnv: Record<string, string>, coverageTarget?: Buffer, faultPresent = copy === "mutant", reachMark = false): StageObservation => {
    const isBuild = stage.startsWith("build_");
    // The fixture's plain variables first; what the stage itself sets wins.
    const env: Record<string, string> = { ...fixture.variables, ...givenEnv, ...(copyRoots.bin ? { PATH: STAGE_PATH } : {}) };
    // The build comes first: in this copy, with the target file as it is now. A build that does not finish
    // stops the stage it was for, with the reason.
    let buildProblem: string | null = null;
    if (ctx.build && !isBuild) {
      const root = copyRoots[copy] ?? copyRoots.original;
      const signature = sha256Hex(readFileSync(join(root, ctx.targetRel)));
      if (builtWith.get(root) !== signature) {
        const built = runStage(`build_${stage}` as StageName, copy, ctx.build.argv, {}, undefined, faultPresent);
        if (built.timed_out) buildProblem = `${BUILD_TIMEOUT}: the build ran past its time limit (${Math.round(ctx.build.deadlineMs / 1000)} s) and was stopped`;
        else if (built.boundary.failures.length > 0 || !built.stopped) buildProblem = `${BUILD_FAILED}: the build's container did not hold its boundary`;
        else if (built.exit_code !== 0) buildProblem = `${BUILD_FAILED}: the build exited ${built.exit_code}`;
        else builtWith.set(root, signature);
      }
    }
    const stageDeadlineMs = isBuild && ctx.build ? ctx.build.deadlineMs : deadlineMs;
    // The probe and the stage each get a new, never-used output folder. A folder deleted and made again at
    // the same path is not the same folder to Docker Desktop's file sharing: the next container sees the
    // deleted one, and every write to it fails.
    const probeOut = mkdtempSync(join(tmp, `probe-${stage}-`));
    const out = mkdtempSync(join(tmp, `out-${stage}-`));
    const framed = env.OPRO_DYNAMIC_PROOF_FRAME === "1";
    // A new key for every stage, handed only to the reporter on stdin; never written anywhere.
    const reportKey = framed ? randomBytes(32) : null;
    // A build writes into its copy; every other stage has the copy read-only.
    const stageMounts = mountsFor(copy, out).map((mount) => (isBuild && mount.target === WORK_REPO ? { ...mount, readonly: false } : mount));
    const request: ContainerRequest = { shape: fixture.shape, mounts: stageMounts, env, workdir: WORK_REPO, command, deadlineMs: stageDeadlineMs, ...(reportKey ? { input: `${reportKey.toString("hex")}\n`, stopAfterReportMs: STOP_AFTER_REPORT_MS } : {}) };
    const probeRequest: ContainerRequest = { shape: fixture.shape, mounts: mountsFor(copy, probeOut), env, workdir: WORK_REPO, command, deadlineMs };
    const copyTargetSha = sha256Hex(readFileSync(join(copyRoots[copy] ?? copyRoots.original, ctx.targetRel)));
    const startedAt = ctx.clock();
    const probe = executor(boundaryProbeRequest(probeRequest));
    const probeReport = probe.exitCode === 0 ? lastJsonLine(probe.stdout) : null;
    const failures =
      probe.exitCode === 0
        ? boundaryFailures(probeReport, probeRequest, fixture.node)
        : [`the probe exited ${probe.exitCode}${probe.timedOut ? " (timeout)" : ""}${probe.stderr ? `: ${redactSecrets(probe.stderr).split("\n")[0]}` : ""}`];
    rmSync(probeOut, { recursive: true, force: true });
    const run = failures.length === 0 && buildProblem === null ? executor(request) : null;
    const stdout = fileRef(runDir, `logs/${stage}.stdout.log`, Buffer.from(redactSecrets(run?.stdout ?? ""), "utf8"));
    const stderr = fileRef(runDir, `logs/${stage}.stderr.log`, Buffer.from(redactSecrets(run?.stderr ?? ""), "utf8"));
    const outputProblems: string[] = buildProblem === null ? [] : [buildProblem];
    let report: FileRef | null = null;
    let observedTests: StageObservation["tests"] = null;
    if (run && reportKey) {
      // The reporter writes nothing to the output folder: a report file there was written by something else.
      let stray = false;
      try {
        lstatSync(join(out, "report.json"));
        stray = true;
      } catch {
        stray = false;
      }
      const read = readReportFrame(run.stdout, run.stderr, reportKey);
      if (stray) outputProblems.push(`${REPORT_TAMPERED}: a report.json was written to the output folder; the reporter never writes one`);
      else if (!("bytes" in read)) outputProblems.push(`${REPORT_TAMPERED}: ${read.problem}`);
      else {
        try {
          const parsed = JSON.parse(read.bytes.toString("utf8"));
          report = fileRef(runDir, `reports/${stage}.json`, read.bytes);
          observedTests = testsFromReport(parsed);
        } catch {
          outputProblems.push(`${REPORT_TAMPERED}: the signed report is not valid JSON`);
        }
      }
      reportKey.fill(0);
    }
    let coverage: FileRef | null = null;
    let spanCount: number | null = null;
    if (run && coverageTarget) {
      const dir = join(out, "coverage");
      const dirStat = existsSync(dir) ? lstatSync(dir) : null;
      if (dirStat && !dirStat.isDirectory()) outputProblems.push("the coverage folder is not a folder");
      else if (dirStat) {
        const files: unknown[] = [];
        for (const name of readdirSync(dir).sort()) {
          if (!name.endsWith(".json")) continue;
          const read = readUntrustedFile(join(dir, name), MAX_COVERAGE_FILE_BYTES);
          if (!("bytes" in read)) {
            outputProblems.push(`coverage/${name} was not read: ${read.problem}`);
            continue;
          }
          try {
            files.push(JSON.parse(read.bytes.toString("utf8")));
          } catch {
            outputProblems.push(`coverage/${name} is not valid JSON`);
          }
        }
        const url = containerFileUrl(ctx.targetRel.split(sep).join("/"));
        spanCount = outputProblems.some((problem) => problem.startsWith("coverage")) ? null : faultSpanCount(files, url, coverageTarget, ctx.faultSpan);
        const kept = files.flatMap((file) => (Array.isArray((file as any)?.result) ? (file as any).result : []).filter((script: any) => script?.url === url));
        coverage = fileRef(runDir, `coverage/${stage}.json`, recordBytes({ url, scripts: kept }));
      }
    }
    if (run && reachMark) {
      // The marker is an empty regular file the wrapped expression wrote; anything else there is not it.
      let mark: ReturnType<typeof lstatSync> | null = null;
      try {
        mark = lstatSync(join(out, REACH_MARK_FILE));
      } catch {
        mark = null;
      }
      spanCount = mark === null ? 0 : mark.isFile() && mark.size === 0 ? 1 : null;
    }
    const observation: StageObservation = {
      version: STAGE_OBSERVATION_VERSION,
      stage,
      run_id: runId,
      run_profile_sha256: ctx.profileSha,
      fault_record_sha256: faultPresent ? ctx.faultRecordSha : null,
      copy,
      copy_target_sha256: copyTargetSha,
      argv: command,
      docker_argv: (run ?? probe).dockerArgv.map((part) => (part === BOUNDARY_PROBE_SOURCE ? "<boundary probe>" : part)),
      boundary: { failures, report: probeReport },
      stopped: probe.stopped && (run?.stopped ?? true),
      output_problems: outputProblems,
      cwd: WORK_REPO,
      env_names: shapeEnvNames(env),
      started_at: startedAt,
      duration_ms: run?.durationMs ?? 0,
      exit_code: run?.exitCode ?? null,
      signal: run?.signal ?? null,
      timed_out: run?.timedOut ?? false,
      ...(run?.timedOut || run?.stoppedAfterReport ? { process_did_not_exit: true as const } : {}),
      tests: observedTests,
      output: run && !framed ? lastJsonLine(run.stdout) : null,
      fault_span_count: coverageTarget || reachMark ? spanCount : null,
      stdout,
      stderr,
      report,
      coverage
    };
    const rel = `stages/${stage}.json`;
    const bytes = recordBytes(observation);
    writeFileAtomic(join(runDir, rel), bytes);
    // Classified from the file as written, never from the object in memory.
    const readBack = JSON.parse(readFileSync(join(runDir, rel), "utf8")) as StageObservation;
    ctx.stages[stage] = readBack;
    ctx.stageRefs.push({ stage, path: rel, sha256: sha256Hex(bytes) });
    rmSync(out, { recursive: true, force: true });
    return readBack;
  };
  const held = (stage: StageObservation): boolean => stage.boundary.failures.length === 0 && stage.stopped && !stage.output_problems.some((problem) => problem.startsWith("build_"));
  /** A copy folder made from another carries that one's build with it. */
  const copied = (from: string, to: string): void => {
    const signature = builtWith.get(from);
    if (signature !== undefined) builtWith.set(to, signature);
  };
  return { runStage, held, copied };
}

/** Plain lines for the terminal. */
export function renderProbeFault(result: ProbeFaultResult): string[] {
  const c = result.classification;
  const lines = [
    `Result: ${c.classification}${c.scope ? ` (scope: ${c.scope === "full_suite" ? "the whole suite" : "the selected tests"})` : ""}${c.reason ? ` — ${c.reason}` : ""}`,
    c.statement,
    `Fault: ${result.fault_record.file} bytes [${result.fault_record.site.bytes.start}, ${result.fault_record.site.bytes.end}) line ${result.fault_record.site.lines.start}: ${result.fault_record.original_text} → ${result.fault_record.replacement_text || "(removed)"}`,
    `Behavior with the oracle's input: ${c.behavioral_difference.status}${c.behavioral_difference.status !== "unknown" ? ` (original ${JSON.stringify(c.behavioral_difference.original)}, fault ${JSON.stringify(c.behavioral_difference.fault)})` : ""}`,
    `Fault line run by the selected tests on the original: ${c.reached_by_selected_tests}`
  ];
  if (c.caught_by.length > 0) lines.push(...c.caught_by.map((test) => `  caught by: ${test.file} › ${test.full_title}${test.at_assertion ? "" : " (not at an assertion)"}`));
  lines.push(`Run folder: ${result.run_dir} (MANIFEST.json lists every file with its sha256)`);
  return lines;
}
