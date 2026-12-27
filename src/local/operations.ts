import { loadRiskConfig } from "./score/riskConfig.js";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  AnalysisMeta,
  CandidateFlowMeta,
  GeneratedTest,
  LocalGraph,
  LOCAL_GRAPH_SCHEMA_VERSION,
  ManifestFileEntry,
  Manifest
} from "./graph/ontology.js";
import {
  AnalyzeFragment,
  ChangedResult,
  ChangedStatus,
  DoctorResult,
  ExplainResult,
  GapsResult,
  GenerateOptions,
  GitRunner,
  MissingEvidenceItem,
  ModelProvider,
  ScoreResult,
  StatusResult,
  UpdateResult
} from "./types.js";
import { Clock, systemClock } from "./util/time.js";
import { redactSecrets } from "./util/redact.js";
import { isPathIgnored, loadIgnore, walkFiles } from "./util/walk.js";
import {
  CONFIG_FILE,
  GRAPH_FILE,
  WORKSPACE_DIR,
  deriveWorkspaceName,
  graphExists,
  initWorkspace,
  loadConfig,
  saveConfig,
  loadGraph,
  saveGraph,
  workspaceInitialized,
  workspacePaths
} from "./workspace.js";
import { ProviderOverride, ProviderName } from "./localConfig.js";
import { allowedProviderConfig, MODEL_USE_OFF_LINE } from "./modelUse.js";
import { behaviorNodes, denominatorComposition } from "./graph/factories.js";
import { summarizeTestEvidence, GeneratedTestEvidence, EvidenceSummary } from "./graph/citations.js";
import { analyzeRepo } from "./analyze/analyzer.js";
import { ParseCache, ParseCacheData } from "./analyze/parseCache.js";
import { ResolverCache } from "./resolve/resolverCache.js";
import { manifestKindOf, roleOf } from "./analyze/classify.js";
import { enrichFromContent } from "./enrich/index.js";
import { scoreGraph } from "./score/score.js";
import { doctorGraph } from "./score/doctor.js";
import { findGaps } from "./gaps/gaps.js";
import { inspectRiskInputHealth, rankPriorityGaps, rankRiskGaps, riskHistoryFingerprint, withRankingCache } from "./score/risk.js";
import { generateTests } from "./generate/generator.js";
import { classifyGeneratedDraftBlocker, type GeneratedDraftBlocker } from "./generate/draftGuidance.js";
import type { ByHandRun } from "./viz/byHand.js";
import { assertMayRunRepositoryCode, isStaticOnly, STATIC_ONLY_REFUSAL } from "./staticOnly.js";
import type { AddonProvenance, PlatformResult } from "./pluginApi.js";
import { publishRun, suppliedCoverage } from "./pluginCalls.js";
import { addonProvenance, addonStatusFor } from "./plugins.js";
import { autoProve, AutoProveResult, NO_KEY_MESSAGE, isEligibleProvableTarget, isNoKeyMessage } from "./autoProve.js";
import { AGENT_RUN_WORKFLOW, GROUNDING_CONTRACT, RunHint, runnableRunHintsFor } from "./generate/runHints.js";
import { buildProvider, DeterministicProvider } from "./generate/providers.js";
import { buildOracle, scoreArm, armMetrics, CompareDimensions, CompareMetrics } from "./generate/compareScore.js";
import { judgeComparison, buildJudgeContext } from "./generate/compareJudge.js";
import {
  renderCompareReportMarkdown,
  renderArmTestsFile,
  renderArmTestsJson,
  testsFileExt,
  testsArtifactName,
  compareTestsFramework
} from "./generate/compareReport.js";
import { buildPack } from "./pack/exporter.js";
import { packToMarkdown } from "./pack/summary.js";
import { validatePack, ValidationResult } from "./pack/validate.js";
import { buildManifest, readGitInfo } from "./freshness/manifest.js";
import { computeFreshness } from "./freshness/status.js";
import { changedImpact } from "./freshness/changed.js";
import { explainTest } from "./explain/explain.js";
import { buildVizPayload } from "./viz/payload.js";
import { renderVizHtml } from "./viz/html.js";
import { buildBehaviorReportDataWithGaps, dominantBlockReason, type DynamicProofReportInput } from "./viz/behaviorReportData.js";
import { denominatorNoun, proofTestLocation, repoWebFromRemote, shortReportPath, type RepoWeb } from "./viz/shortReport.js";
import { buildReportModel, isReportModel, testFileLinks, REPORT_DATA_FILE, REPORT_DATA_VERSION, REPORT_RENDERER_VERSION, worklistRanking, type ProofRow, type ReportModel } from "./viz/reportModel.js";
import { checkedText, renderSummaryReport } from "./viz/summaryReport.js";
import { renderDetailedReport } from "./viz/detailedReport.js";
import { testsCsv, TESTS_CSV_FILE } from "./viz/testsExport.js";
import { computeRunKey, decideReuse, readRunKey, writeRunKey, type ReuseDecision, type RunKeyParts } from "./runReuse.js";
import { ORS_VERSION } from "./score/risk.js";
import { ANALYZER_VERSION } from "./provenance.js";
import { claimOutcomeInvitation, reportFeedback } from "./feedback.js";
import { ORANGEPRO_VERSION } from "./version.js";
import { renderCoverageReport } from "./pack/coverageReport.js";
import { confirmedCoverageByLayer } from "./score/coverage.js";
import { prepareRuntimeCoverage, RuntimeCoveragePrepareResult, type CommandRunner } from "./analyze/coverageArtifacts.js";
import {
  appendLedgerRecord,
  canReproveLanguage,
  loadLedger,
  ledgerStats,
  proofEdgesFor,
  reproveTarget,
  resolveTargetSymbol,
  targetFingerprint,
  targetLanguage,
  type DynamicProofCertificate,
  type Ledger,
  type LedgerRecord,
  type LedgerStats
} from "./ledger.js";
import { loadPatchStatuses } from "./proofRuns.js";
import { buildRtm, provenLedgerRecords, provenSymbolIds, renderRtmCsv, renderRtmMarkdown, type RtmFormat, type RtmResult } from "./rtm.js";
import {
  buildProofDoctor,
  distillProofAttempts,
  loadProofAttempts,
  proofAttemptsFresh,
  PROOF_BLOCKER_GUIDE,
  writeProofAttempts,
  type ProofDoctorResult
} from "./proofDoctor.js";
import { buildArtifactIdentity, PROOF_ORACLE_VERSION } from "./provenance.js";
import { collectModelUsage, type ModelUsage, modelUsageSoFar } from "./modelUsage.js";
import { isReach, notExercisedReason, NOT_EXERCISED_STATUS, type Reach, REACH_UNKNOWN_STATUS, reachUnknownReason, SURVIVED_STATUS, survivorKind } from "./proofReach.js";
import { tryScopedReprove } from "./reprove/scoped.js";
import { resolveContained, toWorkspaceRel } from "./reprove/paths.js";
import { hashBuffer } from "./util/hash.js";
import {
  describeTarget,
  mutationRouteFor,
  sha256Hex,
  TARGET_RECORD_VERSION,
  type ByteSpan,
  type DescribeResult,
  type MutationRoute,
  type TargetDescription,
  type TargetRecord
} from "./contracts/targetRecord.js";
import { locationArgs, locationEditArgs, locationOf, type SourceLocation } from "./contracts/location.js";
import { editForTarget, planEdit, type FaultEditInput } from "./contracts/faultRecord.js";
import { reachesInFile, statementStartFor } from "./analyze/memberSites.js";
import { verifyTargetRecord } from "./changedTargets.js";
import { applyAiLinks, generateAiLinks, summarizeAiLinks, type AiLinkedSummary, type AiLinksResult } from "./aiGraph/links.js";
import { applyAiFlows, generateAiFlows, isValidStoredCandidateFlowMeta, revalidateCandidateFlowMeta, type AiFlowsResult } from "./flows/llmFlowDiscovery.js";
import { summarizeCorpusScope, type CorpusScopeSummary } from "./corpusScope.js";
import { reportProgress } from "./util/progress.js";

export interface AnalyzeSummary {
  graph_path: string;
  sources_count: number;
  entities_count: number;
  relationships_count: number;
  candidate_relationships_count: number;
  /** Testable behaviors (Requirement/UserFlow/BusinessRule). 0 => generate has nothing to target. */
  behavior_anchors_count: number;
  /** Scan coverage signal: files scanned, anchors inferred, and any cap that was hit. */
  analysis: AnalysisMeta;
  /** Optional local runtime coverage preparation/generation result. */
  runtime_coverage_prepare?: RuntimeCoveragePrepareResult;
  /** Weak AI-suggested candidate links in the current graph; separate from coverage/proof. */
  ai_linked: AiLinkedSummary;
  /** opro start only: test files that call at least one counted function (a traced link), and those that call none. */
  test_links?: { test_files: number; linked: number; none: number };
  warnings: string[];
}

export interface ExportResult {
  pack_path: string;
  summary_path: string;
  validation: ValidationResult;
  graph_html_path?: string;
}

export interface GenerateSummary {
  run_id: string | null;
  model_provider: string;
  model_name: string;
  generated_tests: GeneratedTest[];
  /**
   * Validated grounding citations per test: each cited entity resolved against
   * the graph (kind, evidence strength, source_ref) so provenance is verifiable,
   * not just asserted. The keyless grounding contract — ground your test in these.
   */
  evidence: GeneratedTestEvidence[];
  /** Run-level roll-up of validated evidence (proof coverage, broken citations). */
  evidence_summary: EvidenceSummary;
  missing_evidence: MissingEvidenceItem[];
  warnings: string[];
  wrote_repo_files: false;
}

export interface GenerateComparisonArm {
  generated_tests: GeneratedTest[];
  missing_evidence: MissingEvidenceItem[];
  warnings: string[];
  /**
   * Agent run hints for the RUNNABLE tests in this arm (suggested path + run
   * command). Empty for spec-mode (JSON/XML) bodies, which are convert-not-run.
   */
  run_hints: RunHint[];
}

/** Result of `generate --compare`: prompt-only baseline vs Local KG, same model + system prompt. */
export interface GenerateComparison {
  model_provider: string;
  model_name: string;
  /** Which system prompt both arms shared. */
  system_prompt_source: "hosted_reference" | "kit_default";
  /** How the dimension scores were produced. */
  scoring_method: "llm_judge" | "heuristic";
  /** The judge's one-line rationale (llm_judge only). */
  rationale?: string;
  baseline: GenerateComparisonArm;
  grounded: GenerateComparisonArm;
  /** Side-by-side quality scores (0-100) per dimension. */
  scores: { baseline: CompareDimensions; grounded: CompareDimensions };
  /** Raw comparison matrix per arm (correct real-API, invented imports, traceability, ...). */
  matrix: { baseline: CompareMetrics; grounded: CompareMetrics };
  warnings: string[];
  wrote_repo_files: false;
}

export interface RecordRunOptions {
  target_id?: string;
  target_symbol?: string;
  source?: string;
  test_path?: string;
  agent_pass?: boolean;
  vacuous?: boolean;
  evidence_ids?: string[];
  provider?: string;
  model?: string;
  prompt_version?: string;
  run_id?: string;
}

export interface RecordRunResult {
  ledger_path: string;
  record: LedgerRecord;
}

export type DynamicProofRunner = (args: string[], opts?: { cwd?: string; scriptPath?: string }) => {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type DynamicProofReplacementMode = "return-json" | "promise-json";
export type DynamicProofTestRunner = "auto" | "vitest" | "jest" | "mocha" | "node:test" | "pytest";

export interface DynamicProofOptions {
  target_id?: string;
  target_symbol?: string;
  source?: string;
  /** TS/JS: required repo-relative test file. Go: unused (Go selects by test name). */
  test_path?: string;
  /** Go only: fully-anchored `^TestName$` passed to `go test -run`. */
  test_run?: string;
  /**
   * Go only (Slice 2): 1-based test-source line of the assertion that witnesses the target.
   * When set, the Go oracle binds a runtime-named subtest's mutant failure to THIS exact line
   * (a sibling subtest asserting elsewhere is refused). Omit for the exact-name behavior.
   */
  go_assertion_line?: number;
  target_path?: string;
  method?: string;
  /** TS/JS: required inert sentinel body. Go: unused (Go derives its own sentinel). */
  replacement?: string;
  /**
   * TS/JS: the fault as one exact edit inside the target function, in the format `probe-fault --fault-edit`
   * takes. Given in place of `replacement`: the function keeps its own code apart from that edit.
   */
  fault_edit?: FaultEditInput;
  /**
   * TS/JS, with `fault_edit` (or `preview`): a private method, getter, setter or constructor of the target's
   * class, or a function of the same file that is not exported, as the place of the edit. Written `#name`,
   * `name` or `Class.name`. Never a target of its own: the proof is asked for `target_symbol`, and is
   * recorded for it only when it reaches the member in the file and the test ran it.
   */
  member?: string;
  replacement_mode?: DynamicProofReplacementMode;
  runner?: DynamicProofTestRunner;
  /** Python-only custom no-shell command; explicit runner wins when provided. */
  python_runner?: string;
  /** Python-only run-scoped optimization after this project root already preflighted green. */
  skip_preflight?: boolean;
  timeout_ms?: number;
  link_node_modules?: boolean;
  vitest_config?: string;
  jest_config?: string;
  test_env?: string[];
  /** The repository's build as plain words (TS/JS): run in each isolated copy, after the fault, before the test. Falls back to proof.build in the config. */
  build?: string[];
  build_timeout_ms?: number;
  run_id?: string;
  /**
   * TS/JS, bound targets only: return the diff the mutation would make and stop.
   * No test is run and no ledger record is written; `test_path` is not needed.
   */
  preview?: boolean;
  /**
   * A changed-target record for this symbol (TS/JS). A claim, never trusted: its
   * identity is rebuilt from the file, git and the graph and compared field by
   * field, and any difference refuses the proof.
   */
  target_record?: TargetRecord;
}

/** Why a proof was refused without a verdict. Named, so a caller can branch on it and JSON can carry it. */
export const PROOF_REFUSAL_CODES = [
  "unsupported_shape",
  "no_block_body",
  "preview_requires_bound",
  "stale_record",
  "missing_manifest_hash",
  "not_utf8",
  "line_rule_mismatch",
  "stale_hash",
  "prefix_mismatch",
  "brace_scan_mismatch",
  "invalid_binding",
  "binding_not_confirmed",
  "write_outside_copy",
  "symlinked_target",
  "checkout_modified",
  "edit_outside_body",
  "edit_mismatch",
  "operator_not_allowed",
  "no_op_mutation",
  "not_single_site",
  "symbol_not_found",
  "brace_in_signature",
  "brace_in_string",
  "name_mismatch",
  "function_hash_mismatch",
  "name_search_disabled",
  "edit_no_control"
] as const;
export type ProofRefusalCode = (typeof PROOF_REFUSAL_CODES)[number];

/**
 * A named refusal. Nothing was credited, no ledger record is written, and nothing
 * falls back to another mutator.
 */
export class ProofRefusalError extends Error {
  readonly code: ProofRefusalCode;
  constructor(code: ProofRefusalCode, detail: string) {
    super(`prove refused (${code}): ${detail}`);
    this.name = "ProofRefusalError";
    this.code = code;
  }
}

/** What `preview: true` returns instead of a proof: the diff only. */
export interface DynamicProofPreview {
  /** The function's own position: what an edit file for `--fault-edit` must repeat as its `location`. */
  location?: SourceLocation;
  /** With `--member`: the member the position belongs to, and whether the target reaches it inside the file. */
  member?: string;
  reaches?: boolean;
  preview: true;
  target_symbol: string;
  /** Workspace-relative target file. */
  target: string;
  mutation_route: "bound" | "position";
  /** Unified diff of the mutated file against the checkout file. Nothing was written. */
  diff: string;
  file_sha256: string;
  mutated_sha256: string;
  /** Raw bytes of the checkout file the mutation replaces: the function body, braces included. */
  changed_bytes: ByteSpan;
  checkout_unchanged: true;
}

export interface DynamicProofOracleSummary {
  status: string;
  proven: boolean;
  reason?: string;
  /** Whether the mutated function ran under the test; set by the proof scripts that carry a marker. */
  reach?: Reach;
  /** Set for a JS/TS function: always changed by its exact position. Absent for Go, Java and Python. */
  mutation_route?: "bound" | "position";
  /** The repository's build, when one was named: run in the original copy, then in the faulty one after the fault. */
  build?: { command: string[]; baseline_ms: number; mutant_ms: number | null };
  /** Optional language-runner refusal class; absent for legacy TS/Go/Java spikes. */
  category?: "environment_unavailable" | "collection_error" | "project_boundary" | "mutation_unsupported";
  runner?: string;
  replacementMode?: string;
  test?: string;
  target?: string;
  method?: string;
  baseline?: { exitCode?: number; timedOut?: boolean; failureSummary?: string | null };
  mutant?: { exitCode?: number; timedOut?: boolean; assertionFailure?: boolean; catchKind?: string; expected?: string; raised?: string };
  /** What to try next when the original run could not load its packages (JS/TS proof script). */
  hint?: string;
  /** The workspace package the proof ran from when the given root named no test runner. */
  packageRoot?: string;
  medianProofMs?: number | null;
  /** The per-run time limit the proof script used (each language has its own default). */
  timeoutMs?: number;
  /** Redacted runner diagnostics (command/cwd/exit/duration/tail), informational only. */
  diagnostics?: {
    command: string;
    cwd: string;
    exit_code: number | null;
    duration_ms: number;
    failure_class?: "env_unavailable" | "collection_error" | "test_failed" | "timeout";
    stdout_tail: string[];
    stderr_tail: string[];
    runner_fallback?: string[];
  };
  mutation?: { sentinel?: string; source?: string };
}

/**
 * A proof run whose edit lay in a private member and that is not recorded for the public function: the
 * function does not reach the member inside the file, the test did not run the function, or the fault
 * was not caught. The verdict is returned as it is; nothing is written to the ledger.
 */
export interface DynamicProofUncredited {
  credited: false;
  credit_reason: string;
  target_symbol: string;
  member: string;
  oracle: DynamicProofOracleSummary & { reached?: Record<string, string> };
}

export interface DynamicProofResult {
  ledger_path: string;
  record: LedgerRecord;
  oracle: DynamicProofOracleSummary;
  /**
   * G2 (informational): the module root the proof sandboxed, only when it
   * differs from the analyzed source root. Display/diagnostics only — never
   * part of the certificate or the ledger record.
   */
  module_root?: string;
}

/** A trusted-local repo-prep command run in the source checkout before the oracle. */
export interface ProveLoopSetupCommand {
  command: string;
  args?: string[];
  timeout_ms?: number;
}

export interface ProveLoopOptions extends Omit<DynamicProofOptions, "preview"> {
  setup_commands?: ProveLoopSetupCommand[];
  setup_timeout_ms?: number;
}

export interface ProveLoopUnrunnable {
  status: "unrunnable";
  reason: string;
}

/** Setup failed → `unrunnable`; otherwise the unchanged oracle result + refreshed report path. */
export type ProveLoopResult = ProveLoopUnrunnable | (DynamicProofResult & { behavior_coverage_path?: string });

export interface RtmOptions {
  format?: RtmFormat;
  outputPath?: string;
  baseRef?: string;
  statuses?: string[];
  limit?: number;
}

export interface RtmOperationResult extends RtmResult {
  rtm_path: string;
  format: RtmFormat;
}

export interface AiLinksOptions extends ProviderOverride {
  apply?: boolean;
  all?: boolean;
  symbolsPerBehavior?: number;
  maxPromptTokens?: number;
  maxBehaviors?: number;
  progressRange?: { start: number; end: number };
}

export interface AiFlowsOptions extends ProviderOverride {
  apply?: boolean;
}

export interface StartOptions extends ProviderOverride {
  source?: string;
  baseRef?: string;
  includeMarkdown?: boolean;
  generateCoverage?: boolean;
  coverageTimeoutMs?: number;
  ai?: boolean;
  aiAll?: boolean;
  aiFlows?: boolean;
  /** Auto-prove: dynamic-proof budget — the top N viable targets (default 5).
   *  Existing associated tests run first WITHOUT a key. With a key, start also
   *  generates report-visible test drafts for the local top risk rows. */
  autoLimit?: number;
  /** Dynamic targeted-proof attempt budget. Preferred replacement for --auto-limit. */
  proofLimit?: number;
  /** Independent report-visible generated-test draft budget (default 20). */
  generateLimit?: number;
  /** --no-auto: skip auto-prove and restore analyze-only behavior. */
  noAuto?: boolean;
  /** Opt-in v5 batched generation for the auto-prove generation lane. Default (undefined) → v2/deterministic, unchanged. */
  promptVersion?: "v2" | "v5";
  /** --fresh: run in full even when nothing changed since the last run (R14 §5). */
  fresh?: boolean;
}

export interface StartAiResult {
  status: "applied" | "skipped" | "failed";
  reason?: string;
  generate?: AiLinksResult;
  apply?: AiLinksResult;
}

export interface StartAiFlowsResult {
  status: "applied" | "skipped" | "failed";
  reason?: string;
  generate?: AiFlowsResult;
  apply?: AiFlowsResult;
}

export interface StartResult {
  /** Present only when an add-on's answer was used in this run. */
  addon?: AddonProvenance & { supplied_coverage_files?: string[]; upload?: PlatformResult };
  scope: CorpusScopeSummary;
  analyze: AnalyzeSummary;
  ai_links: StartAiResult;
  ai_flows: StartAiFlowsResult;
  ai_linked: AiLinkedSummary;
  graph_html_path?: string;
  behavior_coverage_path?: string;
  coverage_report_path?: string;
  /** Redacted per-flow/per-attempt generation diagnostics for the latest start run. */
  generation_diagnostics_path?: string;
  rtm: RtmOperationResult;
  changed: ChangedResult;
  gaps: GapsResult;
  /** Auto-prove summary (generate→prove on start). Present on every start run. */
  auto_prove: AutoProveResult;
  generation: StartGenerationResult;
  next_actions: string[];
  agent_workflow: string[];
  grounding_contract: string[];
  warnings: string[];
  /** Set when nothing changed since the last run and its reports were reused (R14 §5). */
  unchanged_since?: string;
  /** Whether this run reused the last one, and why not when it ran in full. */
  reuse?: StartReuseSummary;
}

export interface StartReuseSummary {
  status: "reused" | "full";
  /** Why the run was full: fresh, not_git, first_run, missing_outputs, code_changed, inputs_changed, analysis_changed, generation_pending. */
  reason?: string;
  /** When the reused reports were produced. */
  unchanged_since?: string;
  checked_at?: string;
  /** The reports were re-rendered with a newer renderer from the saved data. */
  rerendered?: boolean;
}

export interface StartGenerationResult {
  status: "disabled" | "no_provider" | "no_targets" | "no_results" | "completed" | "completed_with_blockers" | "failed";
  requested: number;
  generated: number;
  runnable: number;
  drafts: number;
  blockers: Partial<Record<GeneratedDraftBlocker, number>>;
  reason?: string;
}

export interface StartGenerationAttemptDiagnostic {
  attempt: number;
  provider: string;
  model: string;
  requested_slots: number;
  persisted_test_intents: number;
  model_planned_tests: number;
  runnable_tests: number;
  manual_fallbacks: number;
  missing_evidence: Array<{ reason: string; needed: string[] }>;
  warnings: string[];
}

export interface StartGenerationFlowDiagnostic {
  target_symbol_external_id: string;
  title: string;
  existing_tests_before_run: number;
  requested_slots: number;
  attempts: StartGenerationAttemptDiagnostic[];
  final_tests: number;
  remaining_shortfall: number;
}

export interface StartGenerationDiagnostics {
  /** F3a: every model call of the run up to the point this file is written. */
  model_usage?: ModelUsage;
  schema_version: 1;
  started_at: string;
  completed_at: string;
  expected_flows: number;
  expected_tests_per_flow: 2;
  persisted_test_intents_this_run: number;
  model_planned_tests_this_run: number;
  manual_fallbacks_this_run: number;
  flows: StartGenerationFlowDiagnostic[];
}

export interface OperationDeps {
  clock: Clock;
  env: NodeJS.ProcessEnv;
  coverageRunner?: CommandRunner;
  dynamicProofRunner?: DynamicProofRunner;
  analyze?: typeof opAnalyze;
  aiProvider?: ModelProvider;
  /** Internal start-orchestration guard: only the final report advances the run baseline. */
  suppressBehaviorReportRefresh?: boolean;
}

function defaultDeps(): OperationDeps {
  return { clock: systemClock, env: process.env };
}

export function dynamicProofSpikePath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "scripts", "spikes", "dynamic-proof-spike.mjs");
}

/**
 * Resolve the Go MODULE root: the nearest `go.mod` ancestor of the target file,
 * searched from the target's directory up to (and including) sourceRoot. For a
 * single-module repo this is sourceRoot itself. Confined to sourceRoot so the spike
 * never sandboxes a directory outside the trusted checkout.
 * ponytail: nearest-ancestor go.mod; multi-module edge cases (nested/replace) resolve to G-INT-3.
 */
/**
 * G2 — confinement bound for module-root walk-up: the walk may pass ABOVE the
 * analyzed source path (fixing `opro start ./subpkg` inside a bigger module)
 * but never escapes the INVOCATION root the user ran opro from. If the analyzed
 * path lies outside the invocation root, keep the old sourceRoot confinement.
 * Discovery/scoping only — the proof gate is untouched, and when the chosen
 * module root differs from the analyzed path it is named in progress output
 * and on the result (module_root).
 */
function moduleRootBound(sourceRoot: string, workspaceRoot: string): string {
  const src = resolve(sourceRoot);
  const ws = resolve(workspaceRoot);
  return src === ws || src.startsWith(ws + sep) ? ws : src;
}

function goModuleRoot(sourceRoot: string, targetRel: string, workspaceRoot: string): string {
  let dir = dirname(resolve(sourceRoot, targetRel));
  const stop = moduleRootBound(sourceRoot, workspaceRoot);
  for (; ;) {
    if (existsSync(join(dir, "go.mod"))) return dir;
    if (dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`No go.mod found for Go target ${targetRel} under ${stop}.`);
}

/**
 * Resolve the Java MODULE root: the nearest `pom.xml` (or `build.gradle` /
 * `build.gradle.kts`) ancestor of the target file, searched from the target's
 * directory up to (and including) sourceRoot. Mirrors goModuleRoot — for a
 * single-module project this is sourceRoot itself. Confined to sourceRoot so the
 * spike never sandboxes a directory outside the trusted checkout.
 * ponytail: nearest-ancestor build file; multi-module reactor edge cases resolve to J-INT-3.
 */
function javaModuleRoot(sourceRoot: string, targetRel: string, workspaceRoot: string): string {
  let dir = dirname(resolve(sourceRoot, targetRel));
  const stop = moduleRootBound(sourceRoot, workspaceRoot);
  for (; ;) {
    if (existsSync(join(dir, "pom.xml")) || existsSync(join(dir, "build.gradle")) || existsSync(join(dir, "build.gradle.kts"))) {
      return dir;
    }
    if (dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`No pom.xml or build.gradle found for Java target ${targetRel} under ${stop}.`);
}

/** Route to the per-language spike. TS/JS keeps the original path; native profiles use their own mechanisms. */
function dynamicProofSpikePathFor(language: string): string {
  if (language === "go" || language === "java" || language === "python") {
    const here = dirname(fileURLToPath(import.meta.url));
    const script =
      language === "go"
        ? "go-dynamic-proof-spike.mjs"
        : language === "java"
          ? "java-dynamic-proof-spike.mjs"
          : "python-dynamic-proof-spike.mjs";
    return resolve(here, "..", "..", "scripts", "spikes", script);
  }
  return dynamicProofSpikePath();
}

export function defaultDynamicProofRunner(args: string[], opts: { cwd?: string; scriptPath?: string } = {}): ReturnType<DynamicProofRunner> {
  assertMayRunRepositoryCode("a dynamic proof run");
  const script = opts.scriptPath ?? dynamicProofSpikePath();
  if (!existsSync(script)) {
    throw new Error(
      `Dynamic proof spike runner not found at ${script}. Run this command from an OrangePro source checkout with scripts/spikes available.`
    );
  }
  const child = spawnSync(process.execPath, [script, ...args], {
    cwd: opts.cwd,
    // The JS/TS proof script refuses a call without an exact position when this is set: OrangePro's
    // commands never change a function found by a search for its name.
    env: { ...process.env, ORANGEPRO_PROOF_NO_NAME_SEARCH: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (child.error) throw child.error;
  return {
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? "",
    exitCode: child.status ?? 1
  };
}

/** Metadata only. A runner process exiting zero is not a mutation proof. */
function runnerProcessDiagnostics(
  run: ReturnType<DynamicProofRunner>,
  args: string[],
  cwd: string,
  scriptPath: string,
  startedAt: number,
  oracle: DynamicProofOracleSummary
): NonNullable<DynamicProofOracleSummary["diagnostics"]> {
  const tail = (text: string): string[] => redactSecrets(text).split(/\r?\n/).filter(Boolean).slice(-20).map((line) => line.slice(0, 500));
  return {
    command: redactSecrets([process.execPath, scriptPath, ...args].join(" ")).slice(0, 4096),
    cwd: redactSecrets(cwd),
    exit_code: Number.isInteger(run.exitCode) ? run.exitCode : null,
    duration_ms: Math.max(0, Date.now() - startedAt),
    ...((oracle.baseline?.timedOut || oracle.mutant?.timedOut) ? { failure_class: "timeout" as const } : {}),
    stdout_tail: run.exitCode === 0 ? [] : tail(run.stdout),
    stderr_tail: tail(run.stderr)
  };
}

/**
 * Whether `start` keeps auto-prove to the repository's own tests, with no drafted test.
 * --no-ai with a real provider configured, or --generate-limit 0: that flag means no drafted
 * test anywhere in the run, auto-prove's own drafting lane included.
 */
export function startProvesExistingTestsOnly(
  opts: { ai?: boolean; generateLimit?: number },
  providerConfigured: boolean,
  deterministicGeneration: boolean
): boolean {
  if (opts.generateLimit !== undefined && Math.floor(opts.generateLimit) <= 0) return true;
  return opts.ai === false && providerConfigured && !deterministicGeneration;
}

/** F3a: every operation that can call a model says what its calls used. */
export interface WithModelUsage {
  model_usage: ModelUsage;
}

export const MODEL_USAGE_FILE = "model-usage.json";

/**
 * Runs an operation, adds its model use to the result, and (for the outermost operation only)
 * writes `.orangepro/model-usage.json`. The file is the last command's use; it is removed
 * from nothing and never read back as evidence.
 */
async function withModelUsage<T extends object>(root: string, command: string, fn: () => Promise<T>): Promise<T & WithModelUsage> {
  const { result, usage, outermost } = await collectModelUsage(fn);
  if (outermost) {
    try {
      const dir = join(root, WORKSPACE_DIR);
      if (existsSync(dir)) writeFileAtomic(join(dir, MODEL_USAGE_FILE), JSON.stringify({ command, ...usage }, null, 2) + "\n");
    } catch {
      // The total is in the result either way; a file that cannot be written fails nothing.
    }
  }
  return { ...result, model_usage: usage };
}

/** Starts every message about a proof script that ended without a result. */
export const PROOF_NOT_STARTED = "The proof could not start";

/**
 * One line: the proof script's own first error line. The script prints its usage text only
 * for a wrong command line, and that is never shown here.
 */
export function proofNotStartedMessage(stderr: string, stdout: string): string {
  const lines = (stderr || stdout || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const usageAt = lines.findIndex((line) => /^usage:/i.test(line));
  const first = (usageAt === -1 ? lines : lines.slice(0, usageAt))[0];
  const cause = first ? redactSecrets(first).slice(0, 300) : "the proof script ended without a result";
  return `${PROOF_NOT_STARTED}: ${cause.replace(/\.$/, "")}.`;
}

function parseDynamicProofJson(stdout: string, stderr: string): DynamicProofOracleSummary {
  try {
    return JSON.parse(stdout) as DynamicProofOracleSummary;
  } catch (err) {
    throw new Error(proofNotStartedMessage(stderr, stdout));
  }
}

/** The Go spike's own JSON shape (scripts/spikes/go-dynamic-proof-spike.mjs). */
export interface GoDynamicProofJson {
  status: string;
  proven: boolean;
  reason?: string;
  reach?: Reach;
  timeoutMs?: number;
  testRun?: string;
  target?: string;
  func?: string;
  baseline?: { exitCode?: number; timedOut?: boolean; failureSummary?: string | null };
  mutant?:
  | { exitCode?: number; timedOut?: boolean; trustedAssertion?: boolean; failureSummary?: string | null }
  | { skipped: true; reason?: string | null };
  medianProofMs?: number | null;
}

/** The label recorded as the cert `sentinel` for a Go proof (Go derives a zero-value return). */
const GO_SENTINEL_LABEL = "go-zero-return";

/**
 * Map the Go spike's JSON onto the SAME language-agnostic DynamicProofOracleSummary the
 * unchanged `dynamicProofSucceeded` and cert block read. This is the ONE trust-adjacent
 * seam, so mapping is STRICT: `assertionFailure` is true ONLY when the Go spike genuinely
 * returned `mutant.trustedAssertion === true`. A skipped/refused mutation, a survived
 * mutation, or any absent field maps to `assertionFailure = false` — never a false Proven.
 */
function mapGoOracle(go: GoDynamicProofJson): DynamicProofOracleSummary {
  const mutant = go.mutant;
  // A refused/skipped mutation co-occurs with status "unrunnable"; it must never close.
  const skipped = Boolean(mutant && "skipped" in mutant && mutant.skipped === true);
  const runMutant = !skipped && mutant ? (mutant as { exitCode?: number; timedOut?: boolean; trustedAssertion?: boolean }) : undefined;
  return {
    status: go.status,
    proven: go.proven === true,
    reason: go.reason,
    ...(isReach(go.reach) ? { reach: go.reach } : {}),
    runner: "go",
    replacementMode: GO_SENTINEL_LABEL,
    test: go.testRun,
    target: go.target,
    method: go.func,
    baseline: go.baseline
      ? { exitCode: go.baseline.exitCode, timedOut: go.baseline.timedOut, failureSummary: go.baseline.failureSummary ?? null }
      : undefined,
    // STRICT: trustedAssertion must be exactly true AND the mutant must carry a NUMERIC non-zero
    // exit code. A missing/undefined/zero exitCode ⇒ assertionFailure=false ⇒ non-close, so the
    // shared gate (which asserts `exitCode !== 0`, where `undefined !== 0` is truthy) can never
    // false-close on an absent exit code. skipped/absent/false ⇒ false ⇒ non-close.
    mutant: runMutant
      ? {
        exitCode: runMutant.exitCode,
        timedOut: runMutant.timedOut,
        assertionFailure:
          runMutant.trustedAssertion === true &&
          typeof runMutant.exitCode === "number" &&
          runMutant.exitCode !== 0
      }
      : { assertionFailure: false },
    medianProofMs: go.medianProofMs,
    ...(typeof go.timeoutMs === "number" ? { timeoutMs: go.timeoutMs } : {})
  };
}

/** Test-only handle on the Go→oracle mapper (the one trust-adjacent seam). */
export function __mapGoOracleForTest(go: GoDynamicProofJson): DynamicProofOracleSummary {
  return mapGoOracle(go);
}

/** The Java spike's own JSON shape (scripts/spikes/java-dynamic-proof-spike.mjs). */
export interface JavaDynamicProofJson {
  status: string;
  proven: boolean;
  reason?: string;
  timeoutMs?: number;
  mode?: string;
  testClass?: string;
  testMethod?: string;
  target?: string;
  method?: string;
  baseline?: { exitCode?: number; timedOut?: boolean; compileFailed?: boolean; targetTestPassed?: boolean; failureSummary?: string | null };
  mutant?:
  | { exitCode?: number; timedOut?: boolean; compileFailed?: boolean; targetTestFailed?: boolean; isAssertion?: boolean; failureType?: string | null; failureSummary?: string | null }
  | { skipped: true; reason?: string | null };
  medianProofMs?: number | null;
}

/** The label recorded as the cert `sentinel` for a Java proof (Java derives a typed sentinel from the return type). */
const JAVA_SENTINEL_LABEL = "java-typed-sentinel";

/**
 * Map the Java spike's JSON onto the SAME language-agnostic DynamicProofOracleSummary the
 * unchanged `dynamicProofSucceeded` and cert block read. This is the ONE trust-adjacent
 * seam, so mapping is STRICT: `assertionFailure` is true ONLY when the Java spike genuinely
 * signalled a trusted JUnit assertion failure — the mutant ran (not skipped), the SAME
 * target test FAILED, AND surefire classified it as a trusted assertion (`isAssertion`).
 * A skipped/refused mutation, a survived (associated_survived) mutation, a compile failure,
 * a non-assertion error, or any absent field maps to `assertionFailure = false` — never a
 * false Proven. The spike itself already gates `status: "proven"` on all of this; the mapper
 * re-derives the assertion signal independently so the cert's `mutant_failed_assertion` never
 * trusts the spike's verdict alone.
 */
function mapJavaOracle(java: JavaDynamicProofJson): DynamicProofOracleSummary {
  const mutant = java.mutant;
  // A refused/skipped mutation co-occurs with status "unrunnable"; it must never close.
  const skipped = Boolean(mutant && "skipped" in mutant && mutant.skipped === true);
  const runMutant = !skipped && mutant
    ? (mutant as { exitCode?: number; timedOut?: boolean; targetTestFailed?: boolean; isAssertion?: boolean })
    : undefined;
  return {
    status: java.status,
    proven: java.proven === true,
    reason: java.reason,
    runner: "junit",
    replacementMode: JAVA_SENTINEL_LABEL,
    test: java.testClass && java.testMethod ? `${java.testClass}#${java.testMethod}` : java.testMethod,
    target: java.target,
    method: java.method,
    baseline: java.baseline
      ? { exitCode: java.baseline.exitCode, timedOut: java.baseline.timedOut, failureSummary: java.baseline.failureSummary ?? null }
      : undefined,
    // STRICT: the mutant must have RUN, FAILED the same target test, the failure must be a trusted
    // JUnit assertion, AND the mutant must carry a NUMERIC non-zero exit code. A missing/undefined/
    // zero exitCode ⇒ assertionFailure=false ⇒ non-close, so the shared gate (which asserts
    // `exitCode !== 0`, where `undefined !== 0` is truthy) can never false-close on an absent exit
    // code. skipped/survived/compile-fail/non-assertion/absent ⇒ false ⇒ non-close.
    mutant: runMutant
      ? {
        exitCode: runMutant.exitCode,
        timedOut: runMutant.timedOut,
        assertionFailure:
          runMutant.targetTestFailed === true &&
          runMutant.isAssertion === true &&
          typeof runMutant.exitCode === "number" &&
          runMutant.exitCode !== 0
      }
      : { assertionFailure: false },
    medianProofMs: java.medianProofMs,
    ...(typeof java.timeoutMs === "number" ? { timeoutMs: java.timeoutMs } : {})
  };
}

/** Test-only handle on the Java→oracle mapper (the one trust-adjacent seam). */
export function __mapJavaOracleForTest(java: JavaDynamicProofJson): DynamicProofOracleSummary {
  return mapJavaOracle(java);
}

function dynamicProofSucceeded(oracle: DynamicProofOracleSummary): boolean {
  return (
    oracle.status === "proven" &&
    oracle.proven === true &&
    oracle.baseline?.exitCode === 0 &&
    oracle.baseline?.timedOut !== true &&
    oracle.mutant?.exitCode !== 0 &&
    oracle.mutant?.assertionFailure === true &&
    oracle.mutant?.timedOut !== true
  );
}

function symbolTargetParts(symExtId: string): { file: string; method: string; memberQualifier?: string } {
  const match = /^sym:(.+)#([^#]+)$/.exec(symExtId);
  if (!match) {
    throw new Error(`Cannot derive dynamic proof target from symbol id: ${symExtId}`);
  }
  const [, file, symbolName] = match;
  const segments = symbolName.split(".").filter(Boolean);
  const method = segments.pop();
  if (!file || !method) {
    throw new Error(`Cannot derive dynamic proof target from symbol id: ${symExtId}`);
  }
  // The owner qualifier of a member id (TS `Class.method`, Go `Recv.M`). The Go
  // lane passes it as --recv so the mutator matches the exact receiver.
  return { file, method, ...(segments.length ? { memberQualifier: segments.join(".") } : {}) };
}

function assertProofTargetMatchesSymbol(opts: DynamicProofOptions, symbolTarget: { file: string; method: string }): void {
  if (opts.target_path !== undefined && opts.target_path !== "") {
    const provided = opts.target_path.split(/[\\/]+/).join("/");
    if (provided !== symbolTarget.file) {
      throw new Error(
        `prove target mismatch: --target-file ${provided} does not match resolved symbol file ${symbolTarget.file}. Dynamic proof certificates must mutate the credited symbol.`
      );
    }
  }
  if (opts.method !== undefined && opts.method !== "" && opts.method !== symbolTarget.method) {
    throw new Error(
      `prove target mismatch: --method ${opts.method} does not match resolved symbol member ${symbolTarget.method}. Dynamic proof certificates must mutate the credited symbol.`
    );
  }
}

export function assertProofSourceMatchesGraph(sourceRoot: string, graph: LocalGraph): void {
  const graphRoot = resolve(graph.workspace.root);
  if (sourceRoot !== graphRoot) {
    throw new Error(
      `prove source mismatch: --source ${sourceRoot} does not match the analyzed graph root ${graphRoot}. Run OrangePro analyze/prove against the same checkout before minting public Proven.`
    );
  }
}

/**
 * Refuse to prove against a target file that changed since analyze: the cert's
 * target_fingerprint is derived from the analyzed graph manifest hash, so proving
 * against different current bytes would credit a proof of the CURRENT source to a
 * STALE graph revision and RTM would show Proven for code the graph never indexed.
 * No manifest entry → the fingerprint is undefined and RTM never counts it.
 */
function assertTargetFileFresh(sourceRoot: string, targetRel: string, graph: LocalGraph): void {
  const analyzedHash = graph.manifest.files[targetRel]?.hash;
  if (analyzedHash === undefined) return;
  const targetAbs = resolveContained(sourceRoot, targetRel);
  if (existsSync(targetAbs) && hashBuffer(readFileSync(targetAbs)) !== analyzedHash) {
    throw new Error(
      `prove: target file ${targetRel} changed since analyze; rerun \`opro analyze\` before proving so the proof binds to the current code.`
    );
  }
}

interface TsJsProofRoute {
  /** null → the file does not show the symbol as a function: refused as `symbol_not_found`. */
  route: MutationRoute | null;
  described: DescribeResult | null;
}

/**
 * Which mutator may touch a TS/JS target. Decided by re-parsing the file as it is on
 * disk now — never from a flag on the graph node and never from the caller.
 */
function routeTsJsProofTarget(targetAbs: string, symbolName: string): TsJsProofRoute {
  if (!existsSync(targetAbs)) return { route: null, described: null };
  const bytes = readFileSync(targetAbs);
  const described = describeTarget(bytes, symbolName);
  if (described.ok) return { route: described.target.mutation_route, described };
  // `not_utf8` and `line_rule_mismatch` are decided before the parse. The route still has
  // to be known: only the bound and unsupported shapes refuse on them, and a symbol the
  // name search handles keeps today's behaviour. A name the file exports only as a
  // colliding `name: function` property has no symbol and is `unsupported_shape` here too.
  return { route: mutationRouteFor(bytes, symbolName), described };
}

/**
 * Run the spike for a bound target. A named refusal from the script becomes a
 * ProofRefusalError; after every attempt, including errors, the checkout file is
 * hashed again and a difference fails the run as `checkout_modified`. Any other
 * answer has to carry the script's own `bound` block for the file hash and body
 * span that were sent: a runner that does not know the binding arguments falls
 * back to its name search, and its result must not be credited as bound.
 */
export function runBoundSpike(
  runner: DynamicProofRunner,
  args: string[],
  sourceRoot: string,
  targetAbs: string,
  targetRel: string,
  fileSha256: string,
  body: ByteSpan
): { run: ReturnType<DynamicProofRunner>; oracle: DynamicProofOracleSummary } {
  let run: ReturnType<DynamicProofRunner>;
  let oracle: DynamicProofOracleSummary;
  try {
    run = runner(args, { cwd: sourceRoot });
    oracle = parseDynamicProofJson(run.stdout, run.stderr);
  } finally {
    if (!existsSync(targetAbs) || sha256Hex(readFileSync(targetAbs)) !== fileSha256) {
      throw new ProofRefusalError("checkout_modified", `${targetRel} changed in the source checkout during the run.`);
    }
  }
  if (oracle.status === "refused") {
    const code = (oracle as { refusal?: unknown }).refusal;
    const detail = redactSecrets(oracle.reason ?? "").replace(/^bound mutation refused \([a-z_]+\): /, "");
    if (typeof code !== "string" || !(PROOF_REFUSAL_CODES as readonly string[]).includes(code)) {
      throw new Error(`Dynamic proof runner returned an unnamed refusal: ${detail}`);
    }
    throw new ProofRefusalError(code as ProofRefusalCode, detail);
  }
  const confirmed = (oracle as { bound?: { fileSha256?: unknown; changedBytes?: { start?: unknown; end?: unknown } } }).bound;
  if (confirmed?.fileSha256 !== fileSha256 || confirmed.changedBytes?.start !== body.start || confirmed.changedBytes?.end !== body.end) {
    throw new ProofRefusalError(
      "binding_not_confirmed",
      `the proof runner did not confirm that it changed ${targetRel} at the recorded position (file hash and body span); its result is not credited.`
    );
  }
  return { run, oracle };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The identity fields `describeTarget` rebuilds from the file alone.
const RECORD_DESCRIPTION_FIELDS = [
  "name",
  "seen_by",
  "shape_form",
  "fn_kind",
  "owner",
  "property",
  "owner_binding",
  "targets",
  "aliases",
  "statement",
  "function",
  "body",
  "file_sha256",
  "function_sha256",
  "mutation_route",
  "declared_name"
] as const satisfies readonly (keyof TargetDescription)[];
// The identity fields that need git or the graph as well.
const RECORD_CONTEXT_FIELDS = ["merged_commit", "package_root", "file", "symbol_id", "via_helper"] as const;

interface TargetRecordContext {
  /** Workspace root (where `.orangepro/` lives). */
  root: string;
  graph: LocalGraph;
  sourceRoot: string;
  /** Graph id of the symbol being proved. */
  target: string;
  /** Scan-root-relative target file. */
  targetRel: string;
  symbolName: string;
  described: DescribeResult | null;
}

/**
 * Repo-relative directory of the nearest `package.json` at or above the file, as the
 * commit has it (`""` = the repository root, or none): the rule a record is written with.
 */
function packageRootInRepo(git: (args: string[]) => string | null, commit: string, fileInRepo: string): string {
  let dir = fileInRepo;
  do {
    dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    if (git(["cat-file", "-e", `${commit}:${dir ? `${dir}/` : ""}package.json`]) !== null) return dir;
  } while (dir !== "");
  return "";
}

/**
 * The helper half of an `affected_through` record: the helper's span and hash are
 * rebuilt from its file, and the link path (helper first, target last, one or two
 * steps) must be made of hard CALLS edges that are in the graph.
 */
function viaHelperHolds(via: unknown, ctx: TargetRecordContext): boolean {
  if (!isPlainRecord(via)) return false;
  if (Object.keys(via).some((key) => !["symbol_id", "function", "function_sha256", "path"].includes(key))) return false;
  const path = via.path;
  if (typeof via.symbol_id !== "string" || !Array.isArray(path) || path.some((id) => typeof id !== "string")) return false;
  const match = /^sym:(.+)#([^#]+)$/.exec(via.symbol_id);
  if (!match) return false;
  let helperAbs: string;
  try {
    helperAbs = resolveContained(ctx.sourceRoot, match[1]!);
  } catch {
    return false;
  }
  if (!existsSync(helperAbs)) return false;
  const helper = describeTarget(readFileSync(helperAbs), match[2]!, { helpers: true });
  if (!helper.ok) return false;
  if (!isDeepStrictEqual(via.function, helper.target.function) || via.function_sha256 !== helper.target.function_sha256) return false;
  if (path.length < 2 || path.length > 3 || path[0] !== via.symbol_id || path[path.length - 1] !== ctx.target) return false;
  const hardCalls = new Set(
    ctx.graph.edges
      .filter((edge) => (edge.relationship_type === "CALLS" || edge.relationship_type === "HELPER_CALLS") && edge.evidence_strength === "hard")
      .map((edge) => `${edge.from_external_id}\u0000${edge.to_external_id}`)
  );
  return path.slice(1).every((caller, index) => hardCalls.has(`${caller}\u0000${path[index]}`));
}

/**
 * The selection half of a record (changed blocks, base commit, reason, rank,
 * uncertainty) is rebuilt from git and the graph by the changed-targets module,
 * which also re-derives the identity. Returns a sentence saying what differs, or
 * null when the record is what git and the graph give now. A proof run does not
 * require a clean tree: every file the record depends on is still compared with
 * the commit.
 */
function selectionDifference(record: TargetRecord, ctx: TargetRecordContext): string | null {
  const check = verifyTargetRecord(ctx.root, record, { cleanTree: false });
  return check.ok ? null : check.message;
}

/**
 * A record handed to the proof operation is a claim. Its identity is rebuilt from the
 * file, git and the graph, and any difference refuses the proof as `stale_record`:
 * a record made at another commit, for another file, or for bytes that have moved.
 */
function assertTargetRecordCurrent(record: unknown, ctx: TargetRecordContext): void {
  const stale = (detail: string): never => {
    throw new ProofRefusalError("stale_record", detail);
  };
  if (!isPlainRecord(record) || record.version !== TARGET_RECORD_VERSION || !isPlainRecord(record.identity) || !isPlainRecord(record.selection)) {
    return stale(`not a target record of version ${TARGET_RECORD_VERSION}.`);
  }
  const identity = record.identity;
  const git = gitRunner(ctx.sourceRoot);
  const head = git(["rev-parse", "HEAD"])?.trim() ?? null;
  const gitPrefix = git(["rev-parse", "--show-prefix"])?.trim() ?? null;
  const graphCommit = ctx.graph.manifest.git?.commit ?? null;
  if (typeof identity.merged_commit !== "string" || !/^[0-9a-f]{40,64}$/.test(identity.merged_commit)) {
    return stale("the record's merged commit is not a full commit id.");
  }
  if (head === null || gitPrefix === null || identity.merged_commit !== head) {
    return stale(`the record was made at commit ${identity.merged_commit}; HEAD of the source checkout is ${head ?? "unknown"}.`);
  }
  if (identity.merged_commit !== graphCommit) {
    return stale(`the record was made at commit ${identity.merged_commit}; the graph was built at ${graphCommit ?? "an unknown commit"}. Rerun \`opro analyze\`.`);
  }
  const described = ctx.described;
  if (!described?.ok) {
    if (described?.refused === "not_utf8" || described?.refused === "line_rule_mismatch") {
      throw new ProofRefusalError(described.refused, `${ctx.targetRel} cannot be bound to exact bytes.`);
    }
    return stale(`${ctx.symbolName} is not a function in ${ctx.targetRel} as it is now.`);
  }
  const now = described.target;
  const differs: string[] = RECORD_DESCRIPTION_FIELDS.filter((field) => !isDeepStrictEqual(identity[field], now[field]));
  if (identity.file !== `${gitPrefix}${ctx.targetRel}`) differs.push("file");
  if (identity.symbol_id !== ctx.target) differs.push("symbol_id");
  if (identity.package_root !== packageRootInRepo(git, head, `${gitPrefix}${ctx.targetRel}`)) differs.push("package_root");
  if (identity.via_helper !== undefined && !viaHelperHolds(identity.via_helper, ctx)) differs.push("via_helper");
  // A field this code cannot rebuild is a claim it cannot check.
  const known: readonly string[] = [...RECORD_DESCRIPTION_FIELDS, ...RECORD_CONTEXT_FIELDS];
  differs.push(...Object.keys(identity).filter((key) => !known.includes(key)));
  if (differs.length > 0) {
    return stale(`the record differs from the file, git or the graph in: ${differs.join(", ")}.`);
  }
  const selectionDiffers = selectionDifference(record as unknown as TargetRecord, ctx);
  if (selectionDiffers !== null) return stale(selectionDiffers);
}

/** Parse a positive-int env override; undefined falls back to the analyzer default. */
function positiveIntEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Read the configurable inferred-flow cap (ORANGEPRO_MAX_FLOWS) from the env. */
function maxFlowsFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  return positiveIntEnv(env.ORANGEPRO_MAX_FLOWS);
}

/** Read the configurable file-scan cap (ORANGEPRO_MAX_FILES) from the env. */
function maxFilesFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  return positiveIntEnv(env.ORANGEPRO_MAX_FILES);
}

/** Read the configurable symbol-extraction cap (ORANGEPRO_MAX_SYMBOLS) from the env. */
function maxSymbolsFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  return positiveIntEnv(env.ORANGEPRO_MAX_SYMBOLS);
}

/** Read the configurable per-file-scan wall-clock budget (ORANGEPRO_MAX_ANALYZE_MS) from the env. */
function maxAnalyzeMsFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  return positiveIntEnv(env.ORANGEPRO_MAX_ANALYZE_MS);
}

/** Path of the persistent parse cache (next to the workspace graph). */
function parseCachePath(graphPath: string): string {
  return join(dirname(graphPath), "parse-cache.json");
}

/** Load the persistent parse cache; a missing/garbage/old-version file starts empty (never trusted). */
function loadParseCache(graphPath: string): ParseCache {
  try {
    const raw = readFileSync(parseCachePath(graphPath), "utf8");
    return new ParseCache(JSON.parse(raw) as ParseCacheData);
  } catch {
    return new ParseCache(null);
  }
}

/** Path of the persistent resolver cache (next to the workspace graph). */
function resolverCachePath(graphPath: string): string {
  return join(dirname(graphPath), "resolver-cache.json");
}

/** Load the persistent resolver cache; a missing/garbage file starts empty (the gate re-validates). */
function loadResolverCache(graphPath: string): ResolverCache {
  try {
    const raw = readFileSync(resolverCachePath(graphPath), "utf8");
    return new ResolverCache(JSON.parse(raw));
  } catch {
    return new ResolverCache(null);
  }
}

// ── helpers ──────────────────────────────────────────────────────────

/** Write atomically (temp + rename) so a concurrent poller never reads a half file. */
function writeFileAtomic(path: string, data: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data, "utf8");
  renameSync(tmp, path);
}

function gitRunner(root: string) {
  return (args: string[]): string | null => {
    try {
      return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString();
    } catch {
      return null;
    }
  };
}

/** Injection-safe `gh` runner (array args, never a shell string); null on failure. */
function ghRunner(root: string) {
  return (args: string[]): string | null => {
    try {
      return execFileSync("gh", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString();
    } catch {
      return null;
    }
  };
}

function fileReaderFor(root: string) {
  const absRoot = resolve(root);
  return (relPath: string): string | null => {
    const abs = resolve(absRoot, relPath);
    // Guard against traversal AND sibling-prefix escapes (e.g. /root vs /root-evil).
    if (abs !== absRoot && !abs.startsWith(absRoot + sep)) return null;
    try {
      return readFileSync(abs, "utf8");
    } catch {
      return null;
    }
  };
}

/**
 * The workspace's own `.orangeproignore`, when OrangePro runs from a workspace other than the scanned
 * folder (J4 item 15, owner yes 11 Dec 2026). Workspace init writes its default rules there; without
 * this they were written but never applied to the scan. Empty when the two are the same folder.
 */
function workspaceIgnoreFiles(workspaceRoot: string, scanRoot: string): string[] {
  let workspace: string;
  let scanned: string;
  try {
    workspace = realpathSync(workspaceRoot);
    scanned = realpathSync(scanRoot);
  } catch {
    return [];
  }
  if (workspace === scanned) return [];
  const file = join(workspace, ".orangeproignore");
  return existsSync(file) ? [file] : [];
}

/** Lightweight content-hash scan (no node building) for freshness checks. */
function scanFileEntries(root: string, extraIgnoreFiles: string[] = []): Record<string, ManifestFileEntry> {
  const ignore = loadIgnore(root, extraIgnoreFiles);
  const files = walkFiles(root, ignore);
  const entries: Record<string, ManifestFileEntry> = {};
  for (const f of files) {
    entries[f.relPath] = { hash: f.hash, size: f.size, kind: manifestKindOf(f.relPath) };
  }
  return entries;
}

function dedupeNodesByExternalId(nodes: LocalGraph["nodes"]): LocalGraph["nodes"] {
  const seen = new Map<string, LocalGraph["nodes"][number]>();
  for (const n of nodes) {
    const prev = seen.get(n.external_id);
    if (!prev || n.confidence > prev.confidence) seen.set(n.external_id, n);
  }
  return [...seen.values()];
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Map<string, T>();
  for (const it of items) if (!seen.has(it.id)) seen.set(it.id, it);
  return [...seen.values()];
}

/** Drop edges whose endpoints are not present — enforces "no dangling edges". */
function pruneDanglingEdges<E extends { from_external_id: string; to_external_id: string }>(
  nodes: LocalGraph["nodes"],
  edges: E[]
): E[] {
  const ids = new Set(nodes.map((n) => n.external_id));
  return edges.filter((e) => ids.has(e.from_external_id) && ids.has(e.to_external_id));
}

/** Discover optional enricher inputs (templates/docs) without LLM. */
function collectEnricherFragments(root: string, extraPaths: string[], includeMarkdown: boolean, extraIgnoreFiles: string[] = []) {
  const fragments: ReturnType<typeof enrichFromContent>[] = [];
  const reader = fileReaderFor(root);
  const seen = new Set<string>();

  const tryFile = (relPath: string) => {
    if (seen.has(relPath)) return;
    seen.add(relPath);
    const content = reader(relPath);
    if (!content) return;
    const frag = enrichFromContent(relPath, content);
    if (frag) fragments.push(frag);
  };

  for (const p of extraPaths) tryFile(p);

  const ignore = loadIgnore(root, extraIgnoreFiles);
  for (const f of walkFiles(root, ignore)) {
    const lower = f.relPath.toLowerCase();
    if (lower.endsWith(".csv")) tryFile(f.relPath);
    else if (
      includeMarkdown &&
      /\.(md|mdx|markdown)$/.test(lower) &&
      /(requirement|template|acceptance|stories|prd|spec|intake)/.test(lower)
    ) {
      tryFile(f.relPath);
    }
  }
  return fragments.filter(Boolean) as NonNullable<ReturnType<typeof enrichFromContent>>[];
}

function buildGraphFromFragments(
  workspaceRoot: string,
  scanRoot: string,
  analyzeFragment: AnalyzeFragment,
  enrichFragments: NonNullable<ReturnType<typeof enrichFromContent>>[],
  now: string
): LocalGraph {
  const paths = workspacePaths(workspaceRoot);
  const config = loadConfig(paths);
  const repoSource = analyzeFragment.sources[0];

  const nodes = dedupeNodesByExternalId([
    ...analyzeFragment.nodes,
    ...enrichFragments.flatMap((f) => f.nodes)
  ]);
  const edges = dedupeById([...analyzeFragment.edges, ...enrichFragments.flatMap((f) => f.edges)]);
  const candidate_edges = dedupeById([
    ...analyzeFragment.candidate_edges,
    ...enrichFragments.flatMap((f) => f.candidate_edges)
  ]);
  const sources = [...analyzeFragment.sources, ...enrichFragments.flatMap((f) => f.sources)];

  const manifest: Manifest = buildManifest(analyzeFragment.file_entries, readGitInfo(gitRunner(scanRoot)), now);
  const prunedEdges = pruneDanglingEdges(nodes, edges);

  const graph: LocalGraph = {
    schema_version: LOCAL_GRAPH_SCHEMA_VERSION,
    workspace: {
      name: config.workspace_name || deriveWorkspaceName(scanRoot),
      root: resolve(scanRoot),
      root_hash: repoSource?.content_hash ?? "sha256:",
      source_upload_policy: "metadata_only"
    },
    created_at: now,
    updated_at: now,
    sources,
    nodes,
    edges: prunedEdges,
    candidate_edges: pruneDanglingEdges(nodes, candidate_edges),
    generation_runs: [],
    generated_tests: [],
    manifest,
    // Composition AND confirmed-by-layer are computed over the MERGED node set
    // (analyzer + enrichers) and the pruned edges, so template/markdown
    // requirements land in the denominator and the confirmed metric agrees with it.
    analysis: {
      ...analyzeFragment.analysis,
      denominator: denominatorComposition({ nodes }),
      confirmed_by_layer: confirmedCoverageByLayer({ nodes, edges: prunedEdges })
    }
  };
  graph.artifact_identity = artifactIdentityFor(graph, scanRoot);
  return graph;
}

function artifactIdentityFor(graph: LocalGraph, repoRoot: string) {
  const health = inspectRiskInputHealth(repoRoot);
  const codeFiles = Object.entries(graph.manifest.files).filter(([, file]) => file.kind === "code").map(([file]) => file);
  return buildArtifactIdentity(graph, {
    configHash: loadRiskConfig(repoRoot).hash,
    history: {
      state: health.history,
      churnWindow: health.churnWindow,
      churnAvailable: health.churnAvailable,
      commitDate: health.commitDate,
      inputFingerprint: riskHistoryFingerprint(repoRoot, codeFiles, health.churnWindow)
    }
  });
}

// ── operations ───────────────────────────────────────────────────────

export function opInit(root: string, deps: OperationDeps = defaultDeps()): { graph_path: string; config_path: string } {
  const { paths } = initWorkspace(root, deps.clock());
  return { graph_path: paths.graphPath, config_path: paths.configPath };
}

export interface AnalyzeOptions {
  /** Source path to scan. Defaults to the workspace root. May differ so the
   *  workspace (.orangepro) never has to be written into the analyzed checkout. */
  source?: string;
  paths?: string[];
  includeMarkdown?: boolean;
  /** Opt-in: run local coverage tooling before analyze so runtime coverage can be ingested. */
  generateCoverage?: boolean;
  /** Per-command timeout for local coverage generation. */
  coverageTimeoutMs?: number;
  /** Internal: opStart owns its own progress percentages and suppresses nested analyze percentages. */
  suppressProgress?: boolean;
}

export interface RuntimeCoverageOptions {
  /** Source path to inspect/generate coverage for. Defaults to the workspace root. */
  source?: string;
  /** Run local test tooling to create coverage artifacts. Detection-only by default. */
  generate?: boolean;
  /** Per-command timeout for generation, in milliseconds. */
  timeoutMs?: number;
}

/**
 * Carry an applied AI candidate-flow lane across a re-analysis. The stored lane
 * is untrusted input: a missing/corrupt old graph or a malformed/invariant-
 * violating lane is dropped (never throws), and re-validation touches ONLY
 * analysis.candidate_flows — never edges, tiers, or the denominator.
 */
function preserveCandidateFlows(graphPath: string, graph: LocalGraph): LocalGraph {
  let previous: CandidateFlowMeta | undefined;
  try {
    if (existsSync(graphPath)) previous = loadGraph(graphPath).analysis?.candidate_flows;
  } catch {
    return graph;
  }
  if (!previous || !isValidStoredCandidateFlowMeta(previous)) return graph;
  try {
    return {
      ...graph,
      analysis: { ...(graph.analysis as AnalysisMeta), candidate_flows: revalidateCandidateFlowMeta(previous, graph) }
    };
  } catch {
    return graph;
  }
}

/**
 * Carry generated tests across a deterministic re-analysis only while the exact
 * target still exists and its source fingerprint is unchanged. This keeps
 * `opro start` additive for unchanged code without presenting an old draft as
 * current after its target changes or disappears.
 */
function preserveGeneratedArtifacts(graphPath: string, graph: LocalGraph): LocalGraph {
  let previous: LocalGraph;
  try {
    if (!existsSync(graphPath)) return graph;
    previous = loadGraph(graphPath);
  } catch {
    return graph;
  }

  const currentSymbols = new Set(
    graph.nodes.filter((node) => node.kind === "CodeSymbol").map((node) => node.external_id)
  );
  const byId = new Map<string, GeneratedTest>();
  for (const test of previous.generated_tests ?? []) {
    const target = test.target_symbol_external_id;
    if (!target || !currentSymbols.has(target) || !test.target_fingerprint || test.stale === true) continue;
    if (targetFingerprint(graph, target) !== test.target_fingerprint) continue;
    if (!byId.has(test.id)) byId.set(test.id, { ...test, pinned: undefined });
  }
  const generatedTests = [...byId.values()];
  if (generatedTests.length === 0) return graph;

  const retainedIds = new Set(generatedTests.map((test) => test.id));
  const generationRuns = (previous.generation_runs ?? [])
    .map((run) => ({
      ...run,
      generated_test_ids: run.generated_test_ids.filter((id) => retainedIds.has(id))
    }))
    .filter((run) => run.generated_test_ids.length > 0);

  return { ...graph, generation_runs: generationRuns, generated_tests: generatedTests };
}

export function opAnalyze(root: string, opts: AnalyzeOptions = {}, deps: OperationDeps = defaultDeps()): AnalyzeSummary {
  const now = deps.clock();
  const paths = workspacePaths(root);
  const scanRoot = opts.source ? resolve(opts.source) : resolve(root);
  // Fail loudly on a typo'd path instead of silently producing an empty graph.
  if (!existsSync(scanRoot)) {
    throw new Error(`Path not found: ${scanRoot}. Pass an existing directory to analyze (e.g. \`opro analyze .\`).`);
  }
  if (!statSync(scanRoot).isDirectory()) {
    throw new Error(`Not a directory: ${scanRoot}. Pass a directory to analyze (e.g. \`opro analyze .\`).`);
  }
  if (!opts.suppressProgress) reportProgress(`analyze: source ${scanRoot}`, { current: 1, total: 4 });
  const runtimeCoveragePrepare = opts.generateCoverage
    ? (!opts.suppressProgress && reportProgress("coverage: generating local runtime coverage before graph build", { current: 2, total: 4 }),
      prepareRuntimeCoverage(scanRoot, { generate: true, timeoutMs: opts.coverageTimeoutMs, runner: deps.coverageRunner }))
    : undefined;

  // Idempotent for existing workspaces and also applies conservative migrations
  // to untouched generated workspace files (for example .orangeproignore).
  initWorkspace(root, now);

  if (!opts.suppressProgress) {
    reportProgress("analyze: parsing source and building deterministic graph", {
      current: opts.generateCoverage ? 3 : 2,
      total: opts.generateCoverage ? 4 : 3
    });
  }
  const parseCache = loadParseCache(paths.graphPath);
  const resolverCache = loadResolverCache(paths.graphPath);
  const extraIgnoreFiles = workspaceIgnoreFiles(root, scanRoot);
  const analyzeFragment = analyzeRepo(scanRoot, {
    extraIgnoreFiles,
    readContent: true,
    maxInferredFlows: maxFlowsFromEnv(deps.env),
    maxFiles: maxFilesFromEnv(deps.env),
    maxSymbols: maxSymbolsFromEnv(deps.env),
    maxAnalyzeMs: maxAnalyzeMsFromEnv(deps.env),
    parseCache,
    resolverCache
  });
  // Persist the (pruned-to-this-run) parse cache so the next analyze reuses unchanged files.
  // Best-effort: a cache write failure must never fail analyze.
  try {
    writeFileAtomic(parseCachePath(paths.graphPath), JSON.stringify(parseCache.toData()));
  } catch {
    /* ignore */
  }
  try {
    writeFileAtomic(resolverCachePath(paths.graphPath), JSON.stringify(resolverCache.toData()));
  } catch {
    /* ignore */
  }
  const extraPaths = (opts.paths ?? []).filter((p) => existsSync(resolve(scanRoot, p)) && /\.(csv|md|mdx|markdown|txt)$/i.test(p));
  const enrichFragments = collectEnricherFragments(scanRoot, extraPaths, opts.includeMarkdown ?? true, extraIgnoreFiles);

  const builtGraph = buildGraphFromFragments(root, scanRoot, analyzeFragment, enrichFragments, now);
  // Applied AI candidate flows must SURVIVE re-analysis, but the stored lane is
  // untrusted (any process can rewrite graph.json) — preserve+re-validate it
  // without ever letting a malformed lane fail analyze.
  const graph = preserveGeneratedArtifacts(
    paths.graphPath,
    preserveCandidateFlows(paths.graphPath, builtGraph)
  );
  if (!opts.suppressProgress) {
    reportProgress("analyze: writing graph.json", { current: opts.generateCoverage ? 4 : 3, total: opts.generateCoverage ? 4 : 3 });
  }
  saveGraph(paths.graphPath, graph);

  const coverageWarnings =
    runtimeCoveragePrepare?.generated
      .filter((g) => !g.ok)
      .map((g) => `coverage generation failed for ${g.language} module ${g.module_dir}: ${g.reason ?? "unknown failure"}`) ?? [];
  const coverageSuccess =
    runtimeCoveragePrepare?.generated
      .filter((g) => g.ok && g.artifact_path)
      .map((g) => `coverage artifact generated for ${g.language} module ${g.module_dir}: ${g.artifact_path}`) ?? [];
  // Risk-config problems must surface on EVERY entry point that ranks, not just `start`.
  const riskConfigWarnings = loadRiskConfig(scanRoot).warnings;
  const warnings = [...coverageSuccess, ...coverageWarnings, ...(runtimeCoveragePrepare?.warnings ?? []), ...analyzeFragment.warnings, ...enrichFragments.flatMap((f) => f.warnings), ...riskConfigWarnings];
  return {
    graph_path: paths.graphPath,
    sources_count: graph.sources.length,
    entities_count: graph.nodes.length,
    relationships_count: graph.edges.length,
    candidate_relationships_count: graph.candidate_edges.length,
    behavior_anchors_count: behaviorNodes(graph).length,
    analysis: graph.analysis ?? analyzeFragment.analysis,
    ...(runtimeCoveragePrepare ? { runtime_coverage_prepare: runtimeCoveragePrepare } : {}),
    ai_linked: summarizeAiLinks(graph),
    warnings
  };
}

export function opRuntimeCoverage(root: string, opts: RuntimeCoverageOptions = {}): RuntimeCoveragePrepareResult {
  const scanRoot = opts.source ? resolve(opts.source) : resolve(root);
  if (!existsSync(scanRoot)) {
    throw new Error(`Path not found: ${scanRoot}. Pass an existing directory to coverage (e.g. \`opro coverage .\`).`);
  }
  if (!statSync(scanRoot).isDirectory()) {
    throw new Error(`Not a directory: ${scanRoot}. Pass a directory to coverage (e.g. \`opro coverage .\`).`);
  }
  return prepareRuntimeCoverage(scanRoot, { generate: opts.generate, timeoutMs: opts.timeoutMs });
}

/** Persist the default provider/model chosen via `opro setup`. Keys are never stored. */
export function opSetModelDefault(
  root: string,
  sel: { provider: ProviderName; model: string },
  deps: OperationDeps = defaultDeps()
): void {
  if (!workspaceInitialized(root)) initWorkspace(root, deps.clock());
  const paths = workspacePaths(root);
  saveConfig(paths, { ...loadConfig(paths), model_default: sel });
}

/** Read the saved default provider/model, if `opro setup` was run. */
export function getModelDefault(root: string): { provider: ProviderName; model: string } | null {
  if (!workspaceInitialized(root)) return null;
  return loadConfig(workspacePaths(root)).model_default ?? null;
}

/** A provider saved in the workspace by `opro setup` names which model; it is never a yes to using one. */
function startProviderOverride(root: string, opts: ProviderOverride): ProviderOverride {
  const modelUse = opts.modelUse ? { modelUse: opts.modelUse } : {};
  if (opts.provider || opts.model) return { provider: opts.provider, model: opts.model, ...modelUse };
  const saved = getModelDefault(root);
  return saved ? { provider: saved.provider, model: saved.model, ...modelUse } : modelUse;
}

/**
 * Resolve the behaviors a diff touches, so `generate --base <ref>` targets only the
 * changed code (PR-scoped generation) instead of the global top gap. Never throws or
 * fabricates: returns structured guidance when there is no usable diff (not a git
 * repo / missing base ref / no changes), or when the diff touches no tracked behavior.
 */
export function resolveDiffTargets(
  root: string,
  baseRef: string | undefined
): { status: ChangedStatus; base_ref: string; target_ids: string[]; guidance?: string } {
  const ch = opChanged(root, baseRef);
  if (ch.status !== "ok") {
    return { status: ch.status, base_ref: ch.base_ref, target_ids: [], guidance: ch.guidance };
  }
  return {
    status: "ok",
    base_ref: ch.base_ref,
    target_ids: ch.affected_behaviors,
    guidance: ch.affected_behaviors.length
      ? undefined
      : `The diff vs ${ch.base_ref} touched no tracked behaviors. Generate without --base, or add requirements/tests for the changed area.`
  };
}

export interface PrCheckoutResult {
  status: "ok" | "gh_missing" | "checkout_failed" | "invalid_pr" | "needs_confirmation" | "dirty_tree";
  pr: number;
  /** The PR's base branch made locally diffable (e.g. "origin/main"), when resolved. */
  base_ref?: string;
  guidance?: string;
}

/**
 * One-command PR support for `generate --pr <n>`: check out the PR via `gh` and
 * resolve its base branch so the diff is scoped to the PR's changes. Side-effecting
 * (switches the working tree via `gh pr checkout` + `git fetch`) and CLI-only.
 *
 * The mutation is gated: it refuses on a dirty working tree (`dirty_tree`) and
 * does NOTHING unless `opts.confirmed` is true — without confirmation it returns
 * `needs_confirmation` and performs no `gh`/`git` write. The non-mutating default
 * is `--base <ref>` (read-only `git diff`); `--pr` is the opt-in escape hatch.
 *
 * Never throws; returns structured guidance for every refusal. Runners are
 * injectable for tests.
 */
export function resolvePrCheckout(
  root: string,
  prNumber: number,
  opts: { gh?: GitRunner; git?: GitRunner; confirmed?: boolean } = {}
): PrCheckoutResult {
  const gh = opts.gh ?? ghRunner(root);
  const git = opts.git ?? gitRunner(root);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return { status: "invalid_pr", pr: prNumber, guidance: "Pass a positive PR number, e.g. `opro generate --pr 123`." };
  }
  if (gh(["--version"]) === null) {
    return {
      status: "gh_missing",
      pr: prNumber,
      guidance:
        "GitHub CLI `gh` was not found. Install it (https://cli.github.com) and run `gh auth login`, or check out the PR yourself and pass --base <ref>."
    };
  }
  // Refuse on a dirty working tree BEFORE any mutation: `gh pr checkout` would
  // either fail or strand uncommitted work. A null porcelain result means git
  // could not report status (not a repo / git error); the checkout below will
  // surface that as checkout_failed rather than us guessing "dirty".
  const porcelain = git(["status", "--porcelain"]);
  if (porcelain !== null && porcelain.trim() !== "") {
    return {
      status: "dirty_tree",
      pr: prNumber,
      guidance:
        `Working tree has uncommitted changes — \`opro generate --pr ${prNumber}\` would run \`gh pr checkout\` and switch branches, ` +
        "risking your work. Commit/stash first, or check out the PR yourself and use the non-mutating `--base <ref>`."
    };
  }
  // No mutation without explicit confirmation. Non-TTY / --json / MCP callers
  // never auto-confirm, so they get this and stop; a TTY user confirms (or
  // passes --yes/--force) before we touch the working tree.
  if (!opts.confirmed) {
    return {
      status: "needs_confirmation",
      pr: prNumber,
      guidance:
        `\`--pr ${prNumber}\` mutates your working tree: it runs \`gh pr checkout ${prNumber}\` (switches branch) and \`git fetch\`. ` +
        "Re-run with --yes (or --force) to confirm, or use the non-mutating default `--base <ref>` to diff without checking out."
    };
  }
  if (gh(["pr", "checkout", String(prNumber)]) === null) {
    return {
      status: "checkout_failed",
      pr: prNumber,
      guidance:
        `Could not check out PR #${prNumber}. Confirm gh is authenticated (gh auth status), this is the correct GitHub repo, ` +
        `the working tree is clean, and #${prNumber} is an open PR.`
    };
  }
  // Resolve the PR's base branch and make it locally diffable.
  const baseName = gh(["pr", "view", String(prNumber), "--json", "baseRefName", "-q", ".baseRefName"])?.trim();
  let base_ref: string | undefined;
  if (baseName) {
    git(["fetch", "origin", baseName]); // best-effort; the base may already be local
    const remoteRef = `origin/${baseName}`;
    if (git(["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`]) !== null) base_ref = remoteRef;
    else if (git(["rev-parse", "--verify", "--quiet", `${baseName}^{commit}`]) !== null) base_ref = baseName;
    else base_ref = remoteRef; // resolveDiffContext will surface a missing-ref guidance if unresolved
  }
  return { status: "ok", pr: prNumber, base_ref };
}

export function opStatus(root: string, deps: OperationDeps = defaultDeps()): StatusResult {
  const paths = workspacePaths(root);
  const initialized = workspaceInitialized(root);
  if (!initialized || !graphExists(root)) {
    return {
      workspace_initialized: initialized,
      graph_path: paths.graphPath,
      last_analyzed_at: null,
      local_only: true,
      sources: {},
      quality_score: null,
      can_generate_tests: false,
      freshness: "missing",
      changed_files: 0,
      analysis: null,
      privacy: { graph_storage: "local", upload_enabled: false, source_snippets_in_pack: false }
    };
  }

  const graph = loadGraph(paths.graphPath);
  const current = scanFileEntries(graph.workspace.root, workspaceIgnoreFiles(root, graph.workspace.root));
  const fresh = computeFreshness(graph, current);
  const score = scoreGraph(graph);

  const sources: Record<string, number> = {};
  for (const s of graph.sources) sources[s.source_system] = (sources[s.source_system] ?? 0) + 1;

  return {
    workspace_initialized: true,
    graph_path: paths.graphPath,
    last_analyzed_at: graph.updated_at,
    local_only: true,
    sources,
    quality_score: score.overall,
    can_generate_tests: score.overall >= 1 && graph.nodes.length > 0,
    freshness: fresh.state,
    changed_files: fresh.changed_files.length,
    analysis: graph.analysis ?? null,
    privacy: { graph_storage: "local", upload_enabled: false, source_snippets_in_pack: false }
  };
}

export function opScore(root: string): ScoreResult {
  return scoreGraph(loadGraph(workspacePaths(root).graphPath));
}

export function opDoctor(root: string): DoctorResult {
  const graph = loadGraph(workspacePaths(root).graphPath);
  return doctorGraph(graph, scoreGraph(graph));
}

/**
 * G1 — proof-focused doctor: why are top targets not Proven?
 * Read-only: consumes the canonical RTM judgment (buildRtm) plus the last run's
 * redacted proof-attempts sidecar. Mints nothing, mutates no ledger, writes no
 * files — under staleness or ambiguity it fails closed to "re-run".
 */
export function opProofDoctor(root: string): ProofDoctorResult {
  const graph = loadGraph(workspacePaths(root).graphPath);
  const ledger = loadLedger(root);
  const rtm = buildRtm(graph, ledger);
  return buildProofDoctor(graph, rtm, loadProofAttempts(root), {}, ledger);
}

export function opGaps(root: string, opts: { limit?: number; min_priority?: string } = {}): GapsResult {
  const graph = loadGraph(workspacePaths(root).graphPath);
  const gaps = findGaps(graph, opts);
  // Ledger proofs are invisible to the graph's hard edges; pass them so a type
  // whose every method is Proven is suppressed instead of ranked.
  const provenIds = provenSymbolIds(graph, loadLedger(root));
  const topRiskGaps = rankRiskGaps(graph, { limit: opts.limit ?? 10, repoRoot: root, provenIds }).map((gap) => ({
    external_id: gap.id,
    title: gap.title,
    file: gap.file,
    risk_score: gap.risk_score,
    incoming_refs: gap.incoming_refs,
    git_churn: gap.git_churn,
    entry_point: gap.entry_point,
    reasons: gap.reasons,
    probability: gap.probability,
    impact: gap.impact,
    detection_difficulty: gap.detection_difficulty,
    fan_out: gap.fan_out,
    route_weight: gap.route_weight,
    data_sensitivity: gap.data_sensitivity,
    flow_position: gap.flow_position,
    complexity_proxy: gap.complexity_proxy,
    is_new_code: gap.is_new_code,
    integration_signal: gap.integration_signal
  }));
  // Same root the ranking itself uses (the analyzed source), not the workspace cwd.
  const riskConfigWarnings = loadRiskConfig(graph.workspace.root).warnings;
  return {
    ...gaps,
    ...(riskConfigWarnings.length ? { warnings: riskConfigWarnings } : {}),
    top_risk_gaps: topRiskGaps,
    risk_model: {
      formula: "OrangePro Risk Score = Probability(1-10) × Impact(1-10) × DetectionDifficulty(1|5|10); P = normalize(git_churn*0.35 + fan_out*0.30 + new_code*15 + complexity*0.20); I = normalize(fan_in*0.30 + route_weight*0.30 + flow_position*0.20 + data_sensitivity*0.20); D = {proven:1, associated:5, none:10}",
      note: "Risk ranking is prioritization only. It does not change Proven, Runs under tests, Linked, No linked test, or coverage percentages."
    }
  };
}

export function opRecordRun(root: string, opts: RecordRunOptions, deps: OperationDeps = defaultDeps()): RecordRunResult {
  const paths = workspacePaths(root);
  const preGraph = loadGraph(paths.graphPath);
  const targetInput = opts.target_symbol ?? opts.target_id;
  const target = targetInput ? resolveTargetSymbol(preGraph, targetInput) : null;
  if (!target) {
    throw new Error("record requires --target-symbol sym:<file>#<Symbol>, or a target id that resolves to exactly one CodeSymbol.");
  }
  const language = targetLanguage(target);
  const preEdges = proofEdgesFor(preGraph, target);
  const sourceRoot = resolve(opts.source ?? root);
  const testRel = opts.test_path ? toWorkspaceRel(sourceRoot, resolveContained(sourceRoot, opts.test_path)) : undefined;
  let status: LedgerRecord["status"] = "unproven";
  let closed = false;
  let newEdges: string[] = [];
  let reason = "";
  let reproveMode: LedgerRecord["reprove_mode"];
  let reproveReason: string | undefined;

  if (!canReproveLanguage(language)) {
    status = "generated_unverifiable";
    reason = `OrangePro cannot dynamically verify ${language} targets yet; recorded separately from kept-rate.`;
  } else if (preEdges.length > 0) {
    status = "unproven";
    reason = "Target already had a static hard edge before this run; record_run is static diagnostics only and public Proven requires orangepro_prove.";
  } else {
    const scoped = tryScopedReprove({
      root: opts.source ?? root,
      graph: preGraph,
      targetSymbol: target,
      preEdges,
      testPath: opts.test_path,
      now: deps.clock()
    });
    let reproved: { closed: boolean; newEdges: string[] };
    if (scoped && scoped.newEdges.length > 0) {
      saveGraph(paths.graphPath, scoped.graph);
      reproved = { closed: true, newEdges: scoped.newEdges };
      reproveMode = "scoped";
      reproveReason = scoped.reason;
    } else {
      (deps.analyze ?? opAnalyze)(root, { source: opts.source ?? root }, deps);
      const postGraph = loadGraph(paths.graphPath);
      reproved = reproveTarget(preEdges, postGraph, target);
      reproveMode = "full";
      reproveReason = opts.test_path
        ? "Scoped confirmer did not produce a hard edge; full re-analysis decided the outcome."
        : "No explicit test path was provided; full re-analysis decided the outcome.";
    }
    newEdges = testRel ? reproved.newEdges.filter((edge) => edge.startsWith(`test:${testRel}->`)) : reproved.newEdges;
    const staticAssociated = newEdges.length > 0;
    closed = false;
    status = "unproven";
    if (testRel && reproved.closed && newEdges.length === 0) {
      reproveReason = `A hard COVERS edge for the target exists, but none came from the provided test (${testRel}); not credited to this attempt.`;
    }
    reason = staticAssociated
      ? reproveMode === "scoped"
        ? "Static COVERS edge found by scoped deterministic confirmation; public Proven still requires a dynamic targeted-proof certificate."
        : "Static COVERS edge found after re-analysis; public Proven still requires a dynamic targeted-proof certificate."
      : opts.vacuous
        ? "No new hard edge; attempt marked vacuous."
        : "No new hard COVERS edge found after re-analysis.";
  }

  return appendLedgerRecord(root, {
    run_id: opts.run_id,
    target_id: opts.target_id,
    target_symbol: target,
    pre_edges: preEdges,
    new_edges: newEdges,
    closed,
    vacuous: opts.vacuous === true,
    agent_pass: opts.agent_pass,
    evidence_ids: opts.evidence_ids ?? [],
    provider: opts.provider,
    model: opts.model,
    prompt_version: opts.prompt_version,
    language,
    artifact_identity: artifactIdentityFor(preGraph, preGraph.workspace.root),
    status,
    reprove_mode: reproveMode,
    reprove_reason: reproveReason,
    reason,
    ts: deps.clock()
  });
}

/**
 * G2 — Python sandbox NARROWING: the nearest pyproject.toml/setup.py/setup.cfg
 * ancestor of the target, confined to sourceRoot, used only when the test also
 * lives inside it. Falls back to sourceRoot (today's behavior) otherwise —
 * this only ever shrinks the copied sandbox, never widens or breaks it.
 */
function pythonModuleRoot(sourceRoot: string, targetRel: string, testRel: string): string {
  const stop = resolve(sourceRoot);
  let dir = dirname(resolve(sourceRoot, targetRel));
  let found: string | null = null;
  for (; ;) {
    if (existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, "setup.py")) || existsSync(join(dir, "setup.cfg"))) {
      found = dir;
      break;
    }
    if (dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!found || found === stop) return stop;
  const testAbs = resolve(sourceRoot, testRel);
  return testAbs === found || testAbs.startsWith(found + sep) ? found : stop;
}

export interface TsJsProofPlan {
  targetAbs: string;
  /** The exact position the proof script changes; every JS/TS target that passes the preflight has one. */
  bound?: { target: TargetDescription; body: ByteSpan; location: SourceLocation; args: string[] };
}

export interface ProofPreflight {
  sourceRoot: string;
  symbolTarget: ReturnType<typeof symbolTargetParts>;
  /** TS/JS targets only. */
  tsjs?: TsJsProofPlan;
}

/**
 * Everything `opDynamicProof` checks before any runner starts, in its order: the source
 * and target the caller named, the manifest hash a record needs, the file's freshness,
 * and for a TS/JS target the mutation route, the record and the binding. The loop wrapper
 * runs the same checks before its setup commands, so a refusal that is already certain
 * (an unsupported shape, a stale record) comes before anything touches the checkout.
 */
export function proofPreflight(root: string, opts: DynamicProofOptions, graph: LocalGraph, target: string, language: string): ProofPreflight {
  const sourceRoot = resolve(opts.source ?? root);
  assertProofSourceMatchesGraph(sourceRoot, graph);
  const symbolTarget = symbolTargetParts(target);
  const providedTargetRel = opts.target_path ? toWorkspaceRel(sourceRoot, resolveContained(sourceRoot, opts.target_path)) : undefined;
  assertProofTargetMatchesSymbol({ ...opts, target_path: providedTargetRel }, symbolTarget);
  const targetRel = symbolTarget.file;
  // Without a record a missing manifest hash is skipped, as before. A record binds the
  // proof to an analyzed revision, so on that path the hash has to be there.
  if (opts.target_record !== undefined && graph.manifest.files[targetRel]?.hash === undefined) {
    throw new ProofRefusalError("missing_manifest_hash", `the graph has no recorded hash for ${targetRel}; rerun \`opro analyze\` before proving from a record.`);
  }
  assertTargetFileFresh(sourceRoot, targetRel, graph);
  if (language !== "typescript") {
    if (opts.preview) {
      throw new ProofRefusalError("preview_requires_bound", `a preview exists only for a JavaScript/TypeScript function changed by its exact position; ${target} is a ${language} target.`);
    }
    if (opts.target_record !== undefined) {
      throw new ProofRefusalError("stale_record", `a target record can only be checked for a JavaScript/TypeScript target; ${target} is a ${language} target.`);
    }
    return { sourceRoot, symbolTarget };
  }
  // Which mutator may touch this function is decided here, by re-parsing the file —
  // never from a flag on the graph node and never from the caller. Every JS/TS function
  // is changed at its exact position (bound or position) or refused: nothing searches by name.
  const targetAbs = resolveContained(sourceRoot, targetRel);
  const symbolName = target.slice(target.lastIndexOf("#") + 1);
  const { route, described } = routeTsJsProofTarget(targetAbs, symbolName);
  if (opts.target_record !== undefined) {
    assertTargetRecordCurrent(opts.target_record, { root, graph, sourceRoot, target, targetRel, symbolName, described });
  }
  if (route === null) {
    throw new ProofRefusalError(
      "symbol_not_found",
      `the parser does not find ${symbolName} as a function in ${targetRel}, so there is no exact position to change.`
    );
  }
  if (route === "unsupported_shape") {
    throw new ProofRefusalError(
      "unsupported_shape",
      `${symbolName} in ${targetRel}: none of its names is written before the body the parser found, so its position cannot be confirmed, or its name also belongs to another top-level function. Nothing was changed.`
    );
  }
  // From here a failure is final: nothing falls back to a search by name.
  if (!described?.ok) {
    const refused = described?.refused === "not_utf8" ? "not_utf8" : "line_rule_mismatch";
    throw new ProofRefusalError(
      refused,
      refused === "not_utf8"
        ? `${targetRel} is not valid UTF-8, so ${symbolName} cannot be bound to exact bytes.`
        : `${targetRel} contains a lone carriage return, U+2028 or U+2029; git and the parser count its lines differently, so ${symbolName} cannot be bound to exact bytes.`
    );
  }
  const { body, targets } = described.target;
  if (route === "bound" && (!targets || targets.length === 0)) {
    throw new ProofRefusalError("invalid_binding", `no assignment target was found before ${symbolName} in ${targetRel}.`);
  }
  if (!body) {
    throw new ProofRefusalError("no_block_body", `${symbolName} in ${targetRel} is an arrow function without a body in braces; there is no block to replace.`);
  }
  const located = locationOf(targetRel, described.target);
  if (!located.ok) throw new ProofRefusalError("invalid_binding", located.reason);
  return {
    sourceRoot,
    symbolTarget,
    tsjs: { targetAbs, bound: { target: described.target, body: body.bytes, location: located.location, args: locationArgs(located.location) } }
  };
}

export function opDynamicProof(root: string, opts: DynamicProofOptions & { preview: true }, deps?: OperationDeps): DynamicProofPreview;
export function opDynamicProof(root: string, opts: DynamicProofOptions & { preview?: false; member: string }, deps?: OperationDeps): DynamicProofResult | DynamicProofUncredited;
export function opDynamicProof(root: string, opts: DynamicProofOptions & { preview?: false }, deps?: OperationDeps): DynamicProofResult;
export function opDynamicProof(
  root: string,
  opts: DynamicProofOptions,
  deps: OperationDeps = defaultDeps()
): DynamicProofResult | DynamicProofPreview | DynamicProofUncredited {
  const paths = workspacePaths(root);
  const graph = loadGraph(paths.graphPath);
  const targetInput = opts.target_symbol ?? opts.target_id;
  const target = targetInput ? resolveTargetSymbol(graph, targetInput) : null;
  if (!target) {
    throw new Error("prove requires --target-symbol sym:<file>#<Symbol>, or a target id that resolves to exactly one CodeSymbol.");
  }
  const language = targetLanguage(target);
  if (language !== "typescript" && language !== "go" && language !== "java" && language !== "python") {
    throw new Error(`prove currently supports JavaScript/TypeScript, Go, Java, and Python targets only; found ${language}.`);
  }
  const { sourceRoot, symbolTarget, tsjs } = proofPreflight(root, opts, graph, target, language);
  const targetRel = symbolTarget.file;
  const method = symbolTarget.method;

  // Per-language routing produces the spike args + a mapped oracle in the SAME
  // DynamicProofOracleSummary shape. Everything from `closed` onward (the trust gate,
  // the cert, appendLedgerRecord, the return summary) is language-agnostic and unchanged.
  let oracle: DynamicProofOracleSummary;
  let mutationRoute: "bound" | "position" | undefined;
  // Set when an exact edit lies in a private member and not in the target itself.
  let memberVia: { name: string; reaches: boolean } | null = null;
  let proofModuleRoot: string | undefined;
  let testRel: string;
  let replacementMode: string;
  let runner: string;
  if (language === "go") {
    // Go selects the target test by NAME (`go test -run ^TestX$`), derives its own
    // zero-value sentinel, and always uses `go test`. No --replacement/--runner/
    // --vitest-config/--jest-config/--test-env/--link-node-modules apply.
    if (!opts.test_run) throw new Error("prove requires --test-run '^TestName$' for Go targets.");
    if (!/^\^.+\$$/.test(opts.test_run)) {
      throw new Error("prove --test-run must be a fully-anchored test name, e.g. '^TestName$'.");
    }
    const goRoot = goModuleRoot(sourceRoot, targetRel, root);
    if (goRoot !== resolve(sourceRoot)) {
      proofModuleRoot = goRoot;
      reportProgress(`proof scope: Go module root ${goRoot} (above the analyzed path)`);
    }
    const args = [
      "--root",
      goRoot,
      "--target",
      relative(goRoot, resolve(sourceRoot, targetRel)).split(sep).join("/"),
      "--func",
      method,
      "--test-run",
      opts.test_run,
      "--json"
    ];
    if (opts.timeout_ms !== undefined) args.push("--timeout-ms", String(opts.timeout_ms));
    // Slice 2: bind a runtime-named subtest's mutant failure to the exact assertion line.
    if (opts.go_assertion_line !== undefined) args.push("--go-assertion-line", String(opts.go_assertion_line));
    // Receiver-qualified method target (`sym:file.go#Recv.M`) → the mutator must
    // match the exact receiver, never a same-named decl on another type.
    if (symbolTarget.memberQualifier) args.push("--recv", symbolTarget.memberQualifier);
    const scriptPath = dynamicProofSpikePathFor("go");
    const startedAt = Date.now();
    const run = (deps.dynamicProofRunner ?? defaultDynamicProofRunner)(args, {
      cwd: goRoot,
      scriptPath
    });
    oracle = mapGoOracle(parseDynamicProofJson(run.stdout, run.stderr) as unknown as GoDynamicProofJson);
    oracle.diagnostics = runnerProcessDiagnostics(run, args, goRoot, scriptPath, startedAt, oracle);
    testRel = opts.test_run;
    replacementMode = GO_SENTINEL_LABEL;
    runner = "go";
  } else if (language === "java") {
    // Java selects the target test by class#method (`mvn test -Dtest=Class#method`),
    // derives its own type-compatible sentinel from the return type, and always uses
    // Surefire. The single `test_run` field carries `Class#method` (FQCN or simple
    // class both accepted by the spike). No --replacement/--runner/--vitest-config/
    // --jest-config/--test-env/--link-node-modules apply.
    if (!opts.test_run) throw new Error("prove requires --test-run 'TestClass#testMethod' for Java targets.");
    const hash = opts.test_run.lastIndexOf("#");
    if (hash <= 0 || hash === opts.test_run.length - 1) {
      throw new Error("prove --test-run must be 'TestClass#testMethod' for Java targets, e.g. 'CalculatorTest#addsTwoNumbers'.");
    }
    const testClass = opts.test_run.slice(0, hash);
    const testMethod = opts.test_run.slice(hash + 1);
    const javaRoot = javaModuleRoot(sourceRoot, targetRel, root);
    if (javaRoot !== resolve(sourceRoot)) {
      proofModuleRoot = javaRoot;
      reportProgress(`proof scope: Java module root ${javaRoot} (above the analyzed path)`);
    }
    const args = [
      "--root",
      javaRoot,
      "--test-class",
      testClass,
      "--test-method",
      testMethod,
      "--target",
      relative(javaRoot, resolve(sourceRoot, targetRel)).split(sep).join("/"),
      "--method",
      method,
      "--json"
    ];
    if (opts.timeout_ms !== undefined) args.push("--timeout-ms", String(opts.timeout_ms));
    const scriptPath = dynamicProofSpikePathFor("java");
    const startedAt = Date.now();
    const run = (deps.dynamicProofRunner ?? defaultDynamicProofRunner)(args, {
      cwd: javaRoot,
      scriptPath
    });
    oracle = mapJavaOracle(parseDynamicProofJson(run.stdout, run.stderr) as unknown as JavaDynamicProofJson);
    oracle.diagnostics = runnerProcessDiagnostics(run, args, javaRoot, scriptPath, startedAt, oracle);
    testRel = opts.test_run;
    replacementMode = JAVA_SENTINEL_LABEL;
    runner = "junit";
  } else if (language === "python") {
    if (!opts.test_path) throw new Error("prove requires --test <path>.");
    if (opts.replacement === undefined) throw new Error("prove requires --replacement <sentinel>.");
    testRel = toWorkspaceRel(sourceRoot, resolveContained(sourceRoot, opts.test_path));
    replacementMode = opts.replacement_mode ?? "return-json";
    runner = opts.runner ?? "auto";
    const configuredPythonRunner = loadRiskConfig(sourceRoot).config.proof.python_runner;
    const pythonRunner = opts.runner !== undefined
      ? (opts.runner === "pytest" ? "python -m pytest" : "auto")
      : (opts.python_runner?.trim() || configuredPythonRunner);
    if (replacementMode !== "return-json") {
      throw new Error("prove --replacement-mode promise-json is not supported for Python targets.");
    }
    if (runner !== "auto" && runner !== "pytest") {
      throw new Error("prove Python targets require --runner auto or --runner pytest.");
    }
    if ((opts.test_env?.length ?? 0) > 0) {
      throw new Error("prove --test-env is not supported for Python targets yet.");
    }
    // R7.1: pass the bounded analyzed root to the Python spike. The spike derives
    // the nearest project from the TEST (not the target), then refuses a target
    // outside that explicit project boundary. Narrowing here from the target would
    // silently erase that boundary evidence in monorepos.
    const pyRoot = resolve(sourceRoot);
    const args = [
      "--root",
      pyRoot,
      "--test",
      testRel,
      "--target",
      targetRel,
      "--func",
      method,
      "--mode",
      "sentinel",
      "--python-runner",
      pythonRunner,
      "--json"
    ];
    if (opts.skip_preflight) args.push("--skip-preflight");
    if (opts.timeout_ms !== undefined) args.push("--timeout-ms", String(opts.timeout_ms));
    // A method's own class (`sym:file.py#Class.method`): the mutator reads it only when the bare name
    // occurs more than once in the file, to pick the function inside that class.
    const pyClass = symbolTarget.memberQualifier?.split(".").pop();
    if (pyClass && /^[A-Za-z_][A-Za-z0-9_]*$/.test(pyClass)) args.push("--class-name", pyClass);
    const run = (deps.dynamicProofRunner ?? defaultDynamicProofRunner)(args, {
      cwd: pyRoot,
      scriptPath: dynamicProofSpikePathFor("python")
    });
    oracle = parseDynamicProofJson(run.stdout, run.stderr);
    if (run.exitCode !== 0 && (oracle.status === "proven" || oracle.proven === true)) {
      throw new Error(`Python proof runner exited ${run.exitCode}; no dynamic proof can be credited. ${redactSecrets(run.stderr).slice(0, 300)}`);
    }
  } else {
    // Which position was decided in the preflight, by re-parsing the file. A JS/TS target
    // always arrives here with one; there is no search by name.
    const { targetAbs, bound } = tsjs as TsJsProofPlan;
    if (!bound) throw new Error(`prove: ${target} reached the proof runner without an exact position.`);
    if (!opts.preview && !opts.test_path) throw new Error("prove requires --test <path>.");
    if (opts.fault_edit && opts.replacement) throw new Error("prove takes --replacement or --fault-edit, not both.");
    const targetName = symbolTarget.memberQualifier ? `${symbolTarget.memberQualifier}.${method}` : method;
    // A private member as the place of the edit. It is described from the file as any function is, and
    // whether the target reaches it inside this file is read from the file too. Nothing is run for either.
    let memberPlan: { name: string; target: TargetDescription; location: SourceLocation; reaches: boolean } | null = null;
    if (opts.member) {
      if (!opts.fault_edit && !opts.preview) throw new Error("prove --member needs --fault-edit: a private member is only the place of an exact edit.");
      const memberBytes = readFileSync(targetAbs);
      const memberName = opts.member.includes(".") || !symbolTarget.memberQualifier ? opts.member : `${symbolTarget.memberQualifier}.${opts.member}`;
      const described = describeTarget(memberBytes, memberName, { helpers: true, members: true });
      if (!described.ok) throw new ProofRefusalError("symbol_not_found", `${memberName} is not a function the parser finds in ${targetRel}.`);
      const located = locationOf(targetRel, described.target);
      if (!located.ok) throw new ProofRefusalError("unsupported_shape", located.reason);
      memberPlan = {
        name: memberName,
        target: described.target,
        location: located.location,
        reaches: memberName === targetName || reachesInFile(memberBytes.toString("utf8"), targetName, memberName)
      };
      if (memberName !== targetName) memberVia = { name: memberName, reaches: memberPlan.reaches };
    }
    if (opts.member && opts.preview && !opts.fault_edit && memberPlan) {
      // The member's own position, to write an edit file from. Nothing is copied, changed or run.
      return {
        preview: true,
        target_symbol: target,
        target: targetRel,
        mutation_route: memberPlan.location.route,
        location: memberPlan.location,
        member: memberPlan.name,
        reaches: memberPlan.reaches,
        diff: "",
        file_sha256: bound.target.file_sha256,
        mutated_sha256: bound.target.file_sha256,
        changed_bytes: { start: memberPlan.location.body.start, end: memberPlan.location.body.start },
        checkout_unchanged: true
      };
    }
    if (!opts.fault_edit && opts.replacement === undefined) throw new Error("prove requires --replacement <sentinel>.");
    const editBase = memberPlan ?? { name: targetName, target: bound.target, location: bound.location };
    // An exact edit is checked here, before anything runs: it must name this function's own position, lie
    // inside its body, change something, and leave a file that still parses.
    let editPlan: { args: string[]; site: { start: number; end: number }; diff: string; mutatedSha256: string } | null = null;
    if (opts.fault_edit) {
      const own = editForTarget(opts.fault_edit, editBase.location);
      if (!own.ok) throw new ProofRefusalError("edit_mismatch", own.message);
      const planned = planEdit(readFileSync(targetAbs), editBase.target, targetRel, own.edit);
      if (!planned.ok) throw new ProofRefusalError(planned.refused === "not_parsable" ? "edit_mismatch" : planned.refused, planned.message);
      if (!planned.plan.parses) throw new ProofRefusalError("edit_mismatch", "the file does not parse with this edit applied, so it is not a fault a test could be judged against.");
      // Run marks: the edited statement (so a fault the test passes on reads "ran but missed" or "not
      // exercised"), and the target when the edit lies in another function (so the proof is recorded for the
      // target only if the test ran it). The first goes right before the statement that holds the edit; when
      // that statement is not directly in a block, it goes at the top of the edited function, which then
      // says only that the function ran. A constructor takes no mark: nothing may come before its `super()`.
      const editedStatement = statementStartFor(readFileSync(targetAbs), planned.plan.site.bytes.start, planned.plan.site.bytes.end);
      const editedMark = editedStatement !== null && editedStatement > editBase.location.body.start
        ? `edited@${editedStatement}:before`
        : `edited@${editBase.location.body.start}`;
      const marks = [
        ...(editBase.name.endsWith(".constructor") ? [] : ["--bound-edit-mark", editedMark]),
        ...(memberVia ? ["--bound-edit-mark", `target@${bound.location.body.start}`] : [])
      ];
      editPlan = {
        args: [...locationEditArgs({
          start: planned.plan.site.bytes.start,
          end: planned.plan.site.bytes.end,
          original_sha256: planned.plan.original_site_sha256,
          replacement: planned.plan.replacement_text,
          planned_sha256: planned.plan.mutated_file_sha256
        }), ...marks],
        site: planned.plan.site.bytes,
        diff: planned.plan.diff,
        mutatedSha256: planned.plan.mutated_file_sha256
      };
    }
    testRel = opts.test_path ? toWorkspaceRel(sourceRoot, resolveContained(sourceRoot, opts.test_path)) : "";
    replacementMode = editPlan ? `fault-edit:${editPlan.mutatedSha256.slice(0, 12)}` : (opts.replacement_mode ?? "return-json");
    runner = opts.runner ?? "auto";
    if (!editPlan && replacementMode !== "return-json" && replacementMode !== "promise-json") {
      throw new Error("prove --replacement-mode must be one of: return-json, promise-json.");
    }
    if (editPlan && opts.replacement_mode !== undefined) throw new Error("prove --replacement-mode does not apply to --fault-edit.");
    if (runner === "pytest") {
      throw new Error("prove --runner pytest requires a Python target.");
    }
    if (runner !== "auto" && runner !== "vitest" && runner !== "jest" && runner !== "mocha" && runner !== "node:test") {
      throw new Error("prove --runner must be one of: auto, vitest, jest, mocha, node:test.");
    }
    if (opts.preview && editPlan) {
      // The planned edit's own diff: nothing is copied or run.
      return {
        preview: true,
        target_symbol: target,
        target: targetRel,
        mutation_route: bound.location.route,
        location: bound.location,
        diff: editPlan.diff,
        file_sha256: bound.target.file_sha256,
        mutated_sha256: editPlan.mutatedSha256,
        changed_bytes: { start: editPlan.site.start, end: editPlan.site.end },
        checkout_unchanged: true
      };
    }
    if (opts.preview) {
      // The diff only: no test run, no ledger record.
      const previewArgs = [
        "--root",
        sourceRoot,
        "--target",
        targetRel,
        "--method",
        method,
        "--replacement",
        opts.replacement ?? "",
        "--replacement-mode",
        replacementMode,
        ...bound.args,
        "--preview",
        "--json"
      ];
      const shown = runBoundSpike(deps.dynamicProofRunner ?? defaultDynamicProofRunner, previewArgs, sourceRoot, targetAbs, targetRel, bound.target.file_sha256, bound.body)
        .oracle as unknown as { status?: unknown; diff?: unknown; bound?: { mutatedSha256?: unknown } };
      if (shown.status !== "preview" || typeof shown.diff !== "string" || typeof shown.bound?.mutatedSha256 !== "string") {
        throw new Error("Dynamic proof runner did not return a preview.");
      }
      return {
        preview: true,
        target_symbol: target,
        target: targetRel,
        mutation_route: bound.location.route,
        // The function's own position, as an edit file for --fault-edit must repeat it.
        location: bound.location,
        diff: shown.diff,
        file_sha256: bound.target.file_sha256,
        mutated_sha256: shown.bound.mutatedSha256,
        changed_bytes: { start: bound.body.start, end: bound.body.end },
        checkout_unchanged: true
      };
    }
    const args = [
      "--root",
      sourceRoot,
      "--test",
      testRel,
      "--target",
      targetRel,
      "--method",
      memberPlan ? memberPlan.location.name : method,
      ...(editPlan ? [] : ["--replacement", opts.replacement ?? "", "--replacement-mode", replacementMode]),
      "--runner",
      runner,
      "--json"
    ];
    if (opts.timeout_ms !== undefined) args.push("--timeout-ms", String(opts.timeout_ms));
    if (opts.link_node_modules) args.push("--link-node-modules");
    if (opts.vitest_config) args.push("--vitest-config", toWorkspaceRel(sourceRoot, resolveContained(sourceRoot, opts.vitest_config)));
    if (opts.jest_config) args.push("--jest-config", toWorkspaceRel(sourceRoot, resolveContained(sourceRoot, opts.jest_config)));
    for (const entry of opts.test_env ?? []) args.push("--test-env", entry);
    // A build named here or in the config runs in each copy after the fault, so a test that imports built files runs the faulty code.
    const buildWords = opts.build && opts.build.length > 0 ? opts.build : loadRiskConfig(sourceRoot).config.proof.build;
    if (buildWords && buildWords.length > 0) {
      if (!buildWords.every((word) => typeof word === "string" && /^[\w@.:=/+-]+$/.test(word))) throw new Error("prove --build takes plain words only (nothing is run through a shell).");
      args.push("--build-json", JSON.stringify(buildWords));
      if (opts.build_timeout_ms !== undefined) args.push("--build-timeout-ms", String(opts.build_timeout_ms));
    }

    const scriptPath = dynamicProofSpikePath();
    const startedAt = Date.now();
    args.push(...(memberPlan ? locationArgs(memberPlan.location) : bound.args), ...(editPlan ? editPlan.args : []));
    const boundRun = runBoundSpike(deps.dynamicProofRunner ?? defaultDynamicProofRunner, args, sourceRoot, targetAbs, targetRel, bound.target.file_sha256, editPlan ? editPlan.site : bound.body);
    oracle = boundRun.oracle;
    oracle.diagnostics = runnerProcessDiagnostics(boundRun.run, args, sourceRoot, scriptPath, startedAt, oracle);
    mutationRoute = bound.location.route;
  }
  oracle = withReachOutcome(withTimeoutOutcome(oracle));
  if (memberVia) {
    // The edit lay in a private member. The proof is recorded for the public function only when that
    // function reaches the member in the file, the test ran the function, and the fault was caught.
    const reached = (oracle as { reached?: Record<string, string> }).reached;
    const caught = dynamicProofSucceeded(oracle);
    const reason = !caught
      ? `not recorded for ${target}: the fault in ${memberVia.name} was not caught at an assertion`
      : !memberVia.reaches
        ? `not credited: ${target.split("#").pop()} does not reach ${memberVia.name} inside this file`
        : reached?.target !== "ran"
          ? `not credited: the test did not run ${target.split("#").pop()} (${reached?.target === "never_ran" ? "it never ran" : "it could not be checked"})`
          : null;
    if (reason) {
      return {
        credited: false,
        credit_reason: reason,
        target_symbol: target,
        member: memberVia.name,
        oracle: {
          status: oracle.status,
          proven: oracle.proven,
          reason: oracle.reason,
          ...(oracle.reach ? { reach: oracle.reach } : {}),
          ...(reached ? { reached } : {}),
          runner: oracle.runner,
          replacementMode,
          test: oracle.test,
          target: oracle.target,
          method: oracle.method,
          baseline: oracle.baseline ? { exitCode: oracle.baseline.exitCode, timedOut: oracle.baseline.timedOut, failureSummary: oracle.baseline.failureSummary ?? null } : undefined,
          mutant: oracle.mutant ? { exitCode: oracle.mutant.exitCode, timedOut: oracle.mutant.timedOut, assertionFailure: oracle.mutant.assertionFailure } : undefined
        }
      };
    }
  }
  const closed = dynamicProofSucceeded(oracle);
  const baselineGreen = oracle.baseline?.exitCode === 0 && oracle.baseline?.timedOut !== true;
  const mutantFailedAssertion = oracle.mutant?.assertionFailure === true && oracle.mutant?.timedOut !== true;
  const artifactIdentity = artifactIdentityFor(graph, sourceRoot);
  const proofDiagnostics = oracle.diagnostics;
  const dynamicProof: DynamicProofCertificate = {
    proof_kind: "dynamic_targeted",
    baseline_green: baselineGreen,
    mutant_failed_assertion: mutantFailedAssertion,
    // Derived from the targeted mutation kill: if the credited subject is mocked/replaced,
    // mutating its real body cannot cause the same test to fail at an assertion.
    target_not_mocked: closed,
    // An exact edit is recorded as what it was (with the hash of the file it made), never as a whole-body return.
    sentinel: replacementMode.startsWith("fault-edit:") ? replacementMode : (oracle.mutation?.sentinel ?? oracle.replacementMode ?? replacementMode),
    // The private member the edit lay in, when the proof came through one.
    ...(memberVia ? { sentinel_source: `via:${memberVia.name}` } : {}),
    ...(oracle.mutation?.source ? { sentinel_source: oracle.mutation.source } : {}),
    runner: oracle.runner ?? runner,
    test_path: oracle.test ?? testRel,
    mutant_status: oracle.status,
    ...(oracle.reach ? { reach: oracle.reach } : {}),
    ...(mutantFailedAssertion ? catchFields(oracle.mutant) : {}),
    oracle_version: PROOF_ORACLE_VERSION,
    run_fingerprint: artifactIdentity.run_fingerprint,
    ...(proofDiagnostics ? proofDiagnostics : {})
  };
  const result = appendLedgerRecord(root, {
    run_id: opts.run_id,
    target_id: opts.target_id,
    target_symbol: target,
    pre_edges: proofEdgesFor(graph, target),
    new_edges: [],
    closed,
    evidence_ids: [],
    language,
    dynamic_proof: dynamicProof,
    artifact_identity: artifactIdentity,
    target_fingerprint: targetFingerprint(graph, target),
    status: closed ? "reproven" : "unproven",
    reason: oracle.reason ?? (closed ? "Dynamic targeted proof closed." : "Dynamic targeted proof did not close."),
    ts: deps.clock()
  });
  return {
    ...result,
    ...(proofModuleRoot ? { module_root: proofModuleRoot } : {}),
    oracle: {
      status: oracle.status,
      proven: oracle.proven,
      reason: oracle.reason,
      ...(oracle.reach ? { reach: oracle.reach } : {}),
      ...(mutationRoute ? { mutation_route: mutationRoute } : {}),
      // The build that ran in each copy, with its time, when one was named.
      ...((oracle as { build?: unknown }).build ? { build: (oracle as { build?: DynamicProofOracleSummary["build"] }).build } : {}),
      runner: oracle.runner,
      replacementMode: replacementMode.startsWith("fault-edit:") ? replacementMode : oracle.replacementMode,
      test: oracle.test,
      target: oracle.target,
      method: oracle.method,
      category: oracle.category,
      diagnostics: oracle.diagnostics,
      mutation: oracle.mutation,
      baseline: oracle.baseline
        ? {
          exitCode: oracle.baseline.exitCode,
          timedOut: oracle.baseline.timedOut,
          // Surface the oracle's already-redacted, single-line baseline failure summary so
          // autoProve can classify WHY a baseline was red (R-1). Transient return-only field:
          // it is NOT written to the ledger cert (the record carries only the dynamic_proof
          // certificate), so raw stderr never lands in the ledger or the report.
          failureSummary: oracle.baseline.failureSummary ?? null
        }
        : undefined,
      mutant: oracle.mutant
        // The faulty run's own failure text is never returned: an assertion message can quote the repository's data.
        ? { exitCode: oracle.mutant.exitCode, timedOut: oracle.mutant.timedOut, assertionFailure: oracle.mutant.assertionFailure, ...(oracle.mutant.assertionFailure === true ? catchFields(oracle.mutant) : {}) }
        : undefined,
      // What to try next when the original run could not load its packages, and the package the proof
      // ran from when the given root named no test runner. Both return-only.
      ...(typeof oracle.hint === "string" ? { hint: oracle.hint } : {}),
      ...(typeof oracle.packageRoot === "string" ? { package_root: oracle.packageRoot } : {}),
      medianProofMs: oracle.medianProofMs,
      ...(typeof oracle.timeoutMs === "number" ? { timeoutMs: oracle.timeoutMs } : {})
    }
  };
}

/**
 * How a Python test caught the fault, as the proof script judged it: at an `assert`, because its
 * `pytest.raises` block ended without raising, or because a different exception was raised inside
 * that block (proof rule v7). The last kind also records what was expected and what was raised:
 * names as written in the code, kept only when they are plain names (no message text, no data).
 */
const CATCH_KINDS = ["assertion", "did_not_raise", "raised_other_exception"] as const;
const PLAIN_EXCEPTION_TEXT = /^[A-Za-z_][A-Za-z0-9_.,() ]{0,119}$/;
function catchFields(mutant: { catchKind?: string; expected?: string; raised?: string } | undefined): Pick<DynamicProofCertificate, "catch_kind" | "catch_expected" | "catch_raised"> {
  const kind = CATCH_KINDS.find((known) => known === mutant?.catchKind);
  if (!kind) return {};
  if (kind !== "raised_other_exception") return { catch_kind: kind };
  return {
    catch_kind: kind,
    ...(typeof mutant?.expected === "string" && PLAIN_EXCEPTION_TEXT.test(mutant.expected) ? { catch_expected: mutant.expected } : {}),
    ...(typeof mutant?.raised === "string" && PLAIN_EXCEPTION_TEXT.test(mutant.raised) ? { catch_raised: mutant.raised } : {})
  };
}

/** The mutant status of a mutated run that the time limit stopped: never a catch, never a survivor. */
export const MUTANT_TIMED_OUT_STATUS = "mutant_timed_out";
export const MUTANT_TIMEOUT_REASON = "the mutated code ran past the time limit";

function limitText(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "its time limit";
  return ms % 1000 === 0 ? `the ${ms / 1000} s time limit` : `the ${ms} ms time limit`;
}

/** "The original code's test ran past the 30 s time limit, so nothing was measured." */
export function baselineTimeoutReason(ms: number | undefined): string {
  return `The original code's test ran past ${limitText(ms)}, so nothing was measured.`;
}

/**
 * One reading of a time-out for every language: a baseline the limit stopped measured
 * nothing; a mutant the limit stopped did not show a catch (and is never Proven, even if
 * the runner also saw an assertion failure before the kill).
 */
export function withTimeoutOutcome(oracle: DynamicProofOracleSummary): DynamicProofOracleSummary {
  // Python's setup and collection steps carry their own category (the sandbox did not start): keep it.
  if (oracle.baseline?.timedOut === true && !oracle.category) {
    return { ...oracle, status: "unrunnable", proven: false, reason: baselineTimeoutReason(oracle.timeoutMs) };
  }
  if (oracle.mutant?.timedOut === true) {
    return {
      ...oracle,
      status: MUTANT_TIMED_OUT_STATUS,
      proven: false,
      reason: MUTANT_TIMEOUT_REASON,
      mutant: { ...oracle.mutant, assertionFailure: false }
    };
  }
  return oracle;
}

/**
 * One reading of a passed-on-the-mutant run for every language. "The test does not catch a
 * break" needs the marker to show the function ran. An empty marker file means the test never
 * ran it. Anything else (no marker in this language, a marker that could not be set up or
 * read) is "reach unknown". It never falls back to a miss.
 */
export function withReachOutcome(oracle: DynamicProofOracleSummary): DynamicProofOracleSummary {
  const reach = isReach(oracle.reach) ? oracle.reach : undefined;
  const kind = survivorKind(oracle.status, reach);
  if (!kind) return oracle;
  if (kind === "ran_but_missed") return { ...oracle, status: SURVIVED_STATUS, reach: "ran" };
  if (kind === "never_ran") {
    return { ...oracle, status: NOT_EXERCISED_STATUS, proven: false, reach: "never_ran", reason: notExercisedReason(oracle.method) };
  }
  return { ...oracle, status: REACH_UNKNOWN_STATUS, proven: false, reach: "unknown", reason: reachUnknownReason(oracle.method) };
}

const SETUP_DEFAULT_TIMEOUT_MS = 30_000;

/** Validate a prove-loop setup command shape (ported from the spike cost-runner). */
function validateSetupCommand(command: ProveLoopSetupCommand, index: number): { command: string; args: string[]; timeout_ms?: number } {
  if (!command || typeof command !== "object") {
    throw new Error(`prove-loop setup command ${index} must be an object`);
  }
  if (typeof command.command !== "string" || command.command.trim() === "") {
    throw new Error(`prove-loop setup command ${index} missing command`);
  }
  if (command.args !== undefined && (!Array.isArray(command.args) || command.args.some((a) => typeof a !== "string"))) {
    throw new Error(`prove-loop setup command ${index} has invalid args`);
  }
  if (command.timeout_ms !== undefined && (!Number.isInteger(command.timeout_ms) || command.timeout_ms <= 0)) {
    throw new Error(`prove-loop setup command ${index} has invalid timeout_ms (must be a positive integer)`);
  }
  return { command: command.command, args: command.args ?? [], timeout_ms: command.timeout_ms };
}

/**
 * Run setup_commands in the source checkout before the oracle makes its isolated
 * baseline/mutant copies. Trusted-local prep only (same posture as test_env). The
 * first non-zero exit or timeout stops the run; the reason redacts secret-looking output.
 */
function runProveLoopSetup(
  sourceRoot: string,
  commands: ReturnType<typeof validateSetupCommand>[],
  defaultTimeoutMs: number | undefined
): { ok: true } | { ok: false; reason: string } {
  if (commands.length > 0 && isStaticOnly()) return { ok: false, reason: STATIC_ONLY_REFUSAL };
  for (const command of commands) {
    const timeoutMs = command.timeout_ms ?? defaultTimeoutMs ?? SETUP_DEFAULT_TIMEOUT_MS;
    const result = spawnSync(command.command, command.args, {
      cwd: sourceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      // A successful `npm ci` / `npm run build` (the main use case) easily exceeds the
      // 1 MiB default, which would SIGTERM the child and be misread as a failure.
      maxBuffer: 64 * 1024 * 1024
    });
    const label = redactSecrets([command.command, ...command.args].join(" "));
    if (result.error) {
      // Spawn-level failure (status is null): ENOENT (bad command), ENOBUFS (output
      // over maxBuffer), ETIMEDOUT, etc. Surface the real code so it is not fabricated
      // as "(exit 1)".
      const err = result.error as NodeJS.ErrnoException;
      const code = err.code ?? "spawn error";
      const detail = redactSecrets(err.message ?? "").split("\n", 1)[0] ?? "";
      return { ok: false, reason: `setup command failed: ${label} (${code}${detail ? `: ${detail}` : ""})` };
    }
    const exitCode = result.status ?? 1;
    if (exitCode !== 0) {
      const detail = redactSecrets((result.stderr || result.stdout || "").trim().split("\n", 1)[0] ?? "");
      return { ok: false, reason: `setup command failed: ${label} (exit ${exitCode})${detail ? `: ${detail}` : ""}` };
    }
  }
  return { ok: true };
}

/**
 * Product wrapper around opDynamicProof: run trusted-local setup in the source
 * checkout, then call the UNCHANGED oracle, then best-effort refresh the report.
 * Setup lives entirely here so the proof primitive stays a small single-shot.
 * A setup failure returns `unrunnable` WITHOUT touching the ledger (setup-didn't-run
 * is an environmental non-event); the oracle is not called and no cert is minted.
 */
export function opProveLoop(root: string, opts: ProveLoopOptions, deps: OperationDeps = defaultDeps()): ProveLoopResult {
  // Resolve the credited symbol up front and apply the SAME TS-only guard opDynamicProof
  // enforces — both BEFORE running setup — so a bad/non-TS target fails fast like `opro
  // prove` and never runs setup or mints a divergent record the primitive would reject.
  const graph = loadGraph(workspacePaths(root).graphPath);
  const targetInput = opts.target_symbol ?? opts.target_id;
  const target = targetInput ? resolveTargetSymbol(graph, targetInput) : null;
  if (!target) {
    throw new Error("prove requires --target-symbol sym:<file>#<Symbol>, or a target id that resolves to exactly one CodeSymbol.");
  }
  const language = targetLanguage(target);
  if (language !== "typescript" && language !== "go" && language !== "java" && language !== "python") {
    throw new Error(`prove currently supports JavaScript/TypeScript, Go, Java, and Python targets only; found ${language}.`);
  }

  const setupCommands = (opts.setup_commands ?? []).map((command, index) => validateSetupCommand(command, index));
  // A named refusal that is already certain (an unsupported shape, a stale record) comes
  // before setup touches the checkout. Anything else the proof would reject is still its
  // own to report after setup, exactly as before. Without setup the proof checks at once.
  if (setupCommands.length > 0) {
    try {
      proofPreflight(root, opts, graph, target, language);
    } catch (error) {
      if (error instanceof ProofRefusalError) throw error;
    }
  }
  const sourceRoot = resolve(opts.source ?? root);
  const setup = runProveLoopSetup(sourceRoot, setupCommands, opts.setup_timeout_ms);
  if (!setup.ok) {
    // Setup did not run: an environmental non-event, not a proof attempt of record.
    // Append NOTHING — a setup flake (e.g. `npm ci` network blip) must never write a
    // newer ledger record that, via RTM latest-wins, clobbers a prior closed cert for
    // this symbol. The oracle is NOT called.
    return { status: "unrunnable", reason: setup.reason };
  }

  // Setup passed (or none) → call opDynamicProof VERBATIM. It copies the now-prepared
  // source, derives the mutation target from the credited symbol, mints the cert.
  const proof = opDynamicProof(
    root,
    {
      target_symbol: opts.target_symbol,
      target_id: opts.target_id,
      source: opts.source,
      test_path: opts.test_path,
      test_run: opts.test_run,
      go_assertion_line: opts.go_assertion_line,
      target_path: opts.target_path,
      method: opts.method,
      replacement: opts.replacement,
      replacement_mode: opts.replacement_mode,
      runner: opts.runner,
      python_runner: opts.python_runner,
      skip_preflight: opts.skip_preflight,
      timeout_ms: opts.timeout_ms,
      link_node_modules: opts.link_node_modules,
      vitest_config: opts.vitest_config,
      jest_config: opts.jest_config,
      test_env: opts.test_env,
      run_id: opts.run_id,
      // A record is a claim to be checked, never dropped on the way through.
      ...(opts.target_record !== undefined ? { target_record: opts.target_record } : {})
    },
    deps
  );

  // Best-effort report refresh (exactly like ai-flows --apply): a render failure
  // must never fail a completed proof — the ledger/cert is already written.
  let behaviorCoveragePath: string | undefined;
  if (!deps.suppressBehaviorReportRefresh) {
    try {
      behaviorCoveragePath = opBehaviorCoverageHtml(root, `${WORKSPACE_DIR}/behavior-coverage.html`).behavior_coverage_path;
    } catch {
      // ponytail: swallow — refresh is advisory; DynamicProofResult carries no warnings channel.
    }
  }
  return { ...proof, ...(behaviorCoveragePath ? { behavior_coverage_path: behaviorCoveragePath } : {}) };
}

export function opStats(root: string): LedgerStats {
  return ledgerStats(root);
}

export function opRtm(root: string, opts: RtmOptions = {}): RtmOperationResult {
  const graph = loadGraph(workspacePaths(root).graphPath);
  let targetIds: string[] | undefined;
  let changedFiles: string[] | undefined;
  let scope: RtmResult["scope"] | undefined;
  if (opts.baseRef) {
    const diff = opChanged(root, opts.baseRef);
    targetIds = diff.affected_behaviors;
    changedFiles = diff.status === "ok" ? diff.changed_files : [];
    scope = {
      base_ref: diff.base_ref,
      status: diff.status,
      ...(diff.guidance ? { guidance: diff.guidance } : {}),
      target_ids: diff.affected_behaviors,
      changed_files: changedFiles
    };
  }
  const format = opts.format ?? "md";
  const result = buildRtm(graph, loadLedger(root), { targetIds, changedFiles, statuses: opts.statuses, limit: opts.limit, scope });
  const ext = format === "json" ? "json" : format === "csv" ? "csv" : "md";
  const absRoot = resolve(root);
  // --out resolves like the sibling commands (export/graph-html/coverage-report):
  // relative to the workspace root, absolute paths honored as-is, no confinement.
  const rtmPath = opts.outputPath ? resolve(absRoot, opts.outputPath) : join(workspacePaths(root).dir, `rtm.${ext}`);
  mkdirSync(dirname(rtmPath), { recursive: true });
  const content = format === "json" ? JSON.stringify(result, null, 2) + "\n" : format === "csv" ? renderRtmCsv(result) : renderRtmMarkdown(result);
  writeFileAtomic(rtmPath, content);
  return { ...result, rtm_path: rtmPath, format };
}

export async function opAiLinks(
  root: string,
  opts: AiLinksOptions = {},
  deps: OperationDeps = defaultDeps()
): Promise<AiLinksResult & WithModelUsage> {
  return withModelUsage(root, "ai-links", () => opAiLinksRun(root, opts, deps));
}

async function opAiLinksRun(
  root: string,
  opts: AiLinksOptions = {},
  deps: OperationDeps
): Promise<AiLinksResult> {
  const paths = workspacePaths(root);
  const graph = loadGraph(paths.graphPath);
  if (opts.apply) {
    const { result, graph: next } = applyAiLinks(root, graph);
    saveGraph(paths.graphPath, { ...next, updated_at: deps.clock() });
    return result;
  }

  const providerEnv = deps.env ?? process.env;
  const allowed = opts.provider === "deterministic" ? { config: null, blocked: false } : allowedProviderConfig(providerEnv, opts);
  const provider = deps.aiProvider ?? (allowed.config ? buildProvider(allowed.config) : null);
  if (!provider) {
    throw new Error(allowed.blocked ? MODEL_USE_OFF_LINE : "No model provider configured. Set OPENAI_API_KEY, ANTHROPIC_API_KEY, or OLLAMA_BASE_URL before running ai-links.");
  }
  return generateAiLinks(
    root,
    graph,
    provider,
    {
      all: opts.all,
      symbolsPerBehavior: opts.symbolsPerBehavior ?? positiveIntEnv(providerEnv.ORANGEPRO_AI_LINK_SYMBOLS_PER_BEHAVIOR),
      maxPromptTokens: opts.maxPromptTokens ?? positiveIntEnv(providerEnv.ORANGEPRO_AI_LINK_MAX_PROMPT_TOKENS),
      maxBehaviors: opts.maxBehaviors ?? positiveIntEnv(providerEnv.ORANGEPRO_AI_LINK_MAX_BEHAVIORS),
      progressRange: opts.progressRange
    },
    deps.clock
  );
}

/**
 * LLM candidate flow discovery (Slice 4). Mirrors opAiLinks: BYOK provider,
 * two-phase generate (stage artifact) / apply (store analysis.candidate_flows).
 * Explicit opt-in only — NEVER auto-run by opStart. Candidate flows are a
 * "verify these" worklist, never evidence.
 */
export async function opAiFlows(
  root: string,
  opts: AiFlowsOptions = {},
  deps: OperationDeps = defaultDeps()
): Promise<AiFlowsResult & WithModelUsage> {
  return withModelUsage(root, "ai-flows", () => opAiFlowsRun(root, opts, deps));
}

async function opAiFlowsRun(
  root: string,
  opts: AiFlowsOptions = {},
  deps: OperationDeps
): Promise<AiFlowsResult> {
  const paths = workspacePaths(root);
  const graph = loadGraph(paths.graphPath);
  if (opts.apply) {
    const { result, graph: next } = applyAiFlows(root, graph);
    saveGraph(paths.graphPath, { ...next, updated_at: deps.clock() });
    // Re-render the behavior report so applied candidate flows are visible.
    // Best-effort: a render failure must never fail apply (graph is saved).
    const warnings = [...result.warnings];
    let behaviorCoveragePath: string | undefined;
    if (!deps.suppressBehaviorReportRefresh) {
      try {
        behaviorCoveragePath = opBehaviorCoverageHtml(root, `${WORKSPACE_DIR}/behavior-coverage.html`).behavior_coverage_path;
      } catch (error) {
        warnings.push(`behavior coverage view not written: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ...result, warnings, ...(behaviorCoveragePath ? { behavior_coverage_path: behaviorCoveragePath } : {}) };
  }

  const providerEnv = deps.env ?? process.env;
  const allowed = opts.provider === "deterministic" ? { config: null, blocked: false } : allowedProviderConfig(providerEnv, opts);
  const provider = deps.aiProvider ?? (allowed.config ? buildProvider(allowed.config) : null);
  if (!provider) {
    throw new Error(allowed.blocked ? MODEL_USE_OFF_LINE : "No model provider configured. Set OPENAI_API_KEY, ANTHROPIC_API_KEY, or OLLAMA_BASE_URL before running ai-flows.");
  }
  return generateAiFlows(root, graph, provider, deps.clock);
}

/**
 * Dependency-manager lockfiles / installed-dep dirs — a diff of ONLY these maps to no behaviors.
 * Language-agnostic (monorepos exist in every ecosystem), not JS-only: JS/TS, Rust, Go, Python,
 * Ruby, PHP, Gradle.
 */
const INSTALL_ARTIFACT_BASENAMES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", // JS/TS
  "cargo.lock",                                                                 // Rust
  "go.sum",                                                                     // Go
  "poetry.lock", "pipfile.lock",                                                // Python
  "gemfile.lock",                                                               // Ruby
  "composer.lock",                                                              // PHP
  "gradle.lockfile"                                                             // Gradle
]);
export function isInstallArtifact(rel: string): boolean {
  const p = rel.split(/[\\/]+/).join("/");
  // installed-dep dirs
  if (/(?:^|\/)(?:node_modules|vendor\/bundle|\.venv)(?:\/|$)/.test(p)) return true;
  return INSTALL_ARTIFACT_BASENAMES.has((p.split("/").pop() ?? "").toLowerCase());
}

/**
 * Auto-prove scope for `opStart`. Explicit `--base` (PR/diff mode) stays scoped to the diff verbatim.
 * DEFAULT `opro start` must NOT let an install-artifact-only diff (e.g. a `package-lock.json` bump)
 * scope auto-prove to zero behaviors and skip the keyless existing-tests-first lane: ignore install
 * artifacts, and scope to the diff ONLY when it maps to >=1 eligible provable CodeSymbol target —
 * otherwise return undefined so autoProve runs the GLOBAL top-5 existing-tests-first pass.
 */
export function autoProveChangedScope(
  graph: LocalGraph,
  changed: ChangedResult,
  baseRef: string | undefined
): string[] | undefined {
  if (changed.status !== "ok") return undefined;
  if (baseRef) return changed.changed_files; // explicit PR/diff mode: unchanged, stay scoped
  const meaningful = changed.changed_files.filter((f) => !isInstallArtifact(f));
  if (meaningful.length === 0) return undefined; // only install artifacts → global top-5
  const changedSet = new Set(meaningful);
  const hasEligibleTarget = graph.nodes.some((n) => {
    if (n.kind !== "CodeSymbol" || !isEligibleProvableTarget(n)) return false;
    const ref = n.provenance?.source_ref;
    const file = typeof n.properties.file === "string" ? n.properties.file : undefined;
    return (ref != null && changedSet.has(ref)) || changedSet.has(n.external_id) || (file != null && changedSet.has(file));
  });
  return hasEligibleTarget ? meaningful : undefined; // no eligible provable target in scope → global top-5
}

function writeStartStaticSnapshot(root: string, baseRef: string | undefined, warnings: string[]): { behaviorCoveragePath?: string } {
  let behaviorCoveragePath: string | undefined;
  try {
    reportProgress("artifacts: writing static behavior view (proof still running)", { current: 4, total: 8 });
    behaviorCoveragePath = opBehaviorCoverageHtml(
      root,
      `${WORKSPACE_DIR}/behavior-coverage.html`,
      { attempted: 0, proven: 0, needsSetup: [] },
      { persistBaseline: false }
    ).behavior_coverage_path;
  } catch (error) {
    warnings.push(`static behavior view not written: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    reportProgress("artifacts: writing static RTM (proof still running)", { current: 4, total: 8 });
    opRtm(root, { format: "md", baseRef, limit: START_RTM_LIMIT });
  } catch (error) {
    warnings.push(`static RTM not written: ${error instanceof Error ? error.message : String(error)}`);
  }
  return behaviorCoveragePath ? { behaviorCoveragePath } : {};
}

export async function opStart(
  root: string,
  opts: StartOptions = {},
  deps: OperationDeps = defaultDeps()
): Promise<StartResult & WithModelUsage> {
  return withModelUsage(root, "start", () => opStartRun(root, opts, deps));
}

async function opStartRun(
  root: string,
  opts: StartOptions = {},
  deps: OperationDeps
): Promise<StartResult> {
  const providerOpts = startProviderOverride(root, opts);
  const scanRoot = opts.source ? resolve(opts.source) : resolve(root);
  const providerEnv = deps.env ?? process.env;
  // R14 §5: when nothing that decides the result changed since the last full run,
  // re-render its reports from the saved data instead of analysing again.
  // An add-on in use is part of what decides the result, so a run made with one is not reused without it.
  const addonStatus = await addonStatusFor(root, scanRoot);
  const baseReuseInput = startRunKeyInput(root, scanRoot, opts, providerOpts, providerEnv, deps);
  const reuseInput: RunKeyInput = addonStatus.state === "loaded"
    ? { ...baseReuseInput, analysisVersions: [...baseReuseInput.analysisVersions, `addon:${addonStatus.name}@${addonStatus.version}`] }
    : baseReuseInput;
  const reuseCheck = startReuseDecision(root, opts, reuseInput);
  if (reuseCheck.decision.kind === "reuse") {
    const reused = reuseStart(root, reuseCheck.decision, deps);
    if (reused) return reused;
  }
  const runReason = reuseCheck.decision.kind === "full" ? reuseCheck.decision.reason : "missing_outputs";
  // Item 34: static-only reads and drafts, and runs nothing from the repository (no coverage run, no proof).
  const staticOnly = isStaticOnly(providerEnv);
  // `start` writes advisory/intermediate views before the final report. Keep
  // those helpers from advancing report-baseline.json mid-run.
  const providerDeps = { ...deps, env: providerEnv, suppressBehaviorReportRefresh: true };
  const scope = summarizeCorpusScope(scanRoot);
  reportProgress(`start: preflight found ${scope.files.toLocaleString()} source/doc file(s)`, { current: 1, total: 8 });
  reportProgress("start: running deterministic analysis", { current: 2, total: 8 });
  const analyze = (deps.analyze ?? opAnalyze)(
    root,
    {
      source: opts.source ?? root,
      includeMarkdown: opts.includeMarkdown,
      generateCoverage: opts.generateCoverage && !staticOnly,
      coverageTimeoutMs: opts.coverageTimeoutMs,
      suppressProgress: true
    },
    deps
  );
  const warnings = [...analyze.warnings];
  // Add-on: coverage files it supplies are recorded with their source. They are not counted as evidence.
  const addonCoverage = staticOnly ? null : await suppliedCoverage(root, scanRoot, workspacePaths(root).dir);
  for (const refused of addonCoverage?.refused ?? []) warnings.push(`pro add-on: a coverage file outside the workspace folder was refused (${refused}).`);
  if (staticOnly && opts.generateCoverage) warnings.push("static-only: --generate-coverage ignored; the repository's tests are not run.");
  reportProgress("start: deterministic graph is ready", { current: 4, total: 8 });
  // A per-repo/user risk config that fails to parse must announce itself here, not
  // silently revert to defaults (round-three review finding #1).
  const loadedRiskConfig = loadRiskConfig(scanRoot);
  for (const w of loadedRiskConfig.warnings) warnings.push(w);
  const staticSnapshot = writeStartStaticSnapshot(root, opts.baseRef, warnings);

  const aiAllowed = allowedProviderConfig(providerEnv, providerOpts);
  const aiProviderConfigured = deps.aiProvider !== undefined || aiAllowed.config !== null;
  const aiOffReason = (fallback: string): string => (aiAllowed.blocked ? MODEL_USE_OFF_LINE : fallback);
  const resolvedGenerationProvider = deps.aiProvider ?? resolveGenerationProvider(providerEnv, providerOpts);
  const generationProviderConfigured = resolvedGenerationProvider !== null;
  const deterministicGeneration = resolvedGenerationProvider?.providerName === "deterministic";
  let aiLinks: StartAiResult = { status: "skipped", reason: "AI candidate links disabled for this run." };
  if (opts.ai !== false) {
    if (!aiProviderConfigured) {
      reportProgress(aiAllowed.blocked ? "ai: skipped — model use is off" : "ai: skipped — no local provider key/base URL found", { current: 5, total: 8 });
      aiLinks = {
        status: "skipped",
        reason: aiOffReason("No model provider configured; set OPENAI_API_KEY, ANTHROPIC_API_KEY, or OLLAMA_BASE_URL to auto-apply weak AI grounding.")
      };
    } else {
      try {
        reportProgress("ai: generating weak candidate links from the coverage-aware graph", { current: 5, total: 8 });
        const generated = await opAiLinks(root, { ...providerOpts, all: opts.aiAll, progressRange: { start: 63, end: 75 } }, providerDeps);
        reportProgress("ai: applying weak candidate links", { current: 6, total: 8 });
        const applied = await opAiLinks(root, { apply: true }, providerDeps);
        aiLinks = { status: "applied", generate: generated, apply: applied };
        warnings.push(...generated.warnings, ...applied.warnings);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        aiLinks = { status: "failed", reason };
        warnings.push(`AI candidate links skipped: ${reason}`);
      }
    }
  }

  let aiFlows: StartAiFlowsResult = { status: "skipped", reason: "AI candidate flows disabled for this run." };
  if (opts.ai !== false && opts.aiFlows !== false) {
    if (!aiProviderConfigured) {
      aiFlows = {
        status: "skipped",
        reason: aiOffReason("No model provider configured; set OPENAI_API_KEY, ANTHROPIC_API_KEY, or OLLAMA_BASE_URL to auto-apply AI candidate flows.")
      };
    } else {
      try {
        reportProgress("ai-flows: generating candidate behavior-flow worklist", { current: 6, total: 8 });
        const generated = await opAiFlows(root, providerOpts, providerDeps);
        reportProgress("ai-flows: applying candidate behavior-flow worklist", { current: 6, total: 8 });
        const applied = await opAiFlows(root, { apply: true }, providerDeps);
        aiFlows = { status: "applied", generate: generated, apply: applied };
        warnings.push(...generated.warnings, ...applied.warnings);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        aiFlows = { status: "failed", reason };
        warnings.push(`AI candidate flows skipped: ${reason}`);
      }
    }
  }

  // PR scope is computed once here so auto-prove can scope to the diff and the later
  // summary can reuse it.
  const changed = opChanged(root, opts.baseRef);

  // Auto-prove (PR 1): key-gated generate→prove for the top provable TS/JS targets.
  // Runs BEFORE the report/RTM writes below so they reflect any freshly-minted Proven.
  // Proof is minted only by opProveLoop's UNCHANGED oracle; no key ⇒ no files, no proof.
  reportProgress(
    opts.noAuto
      ? "auto-prove: disabled (--no-auto)"
      : staticOnly
        ? "auto-prove: disabled (static-only: the repository's tests are not run)"
        : opts.proofLimit === 0
          ? "auto-prove: disabled (--proof-limit 0)"
          : opts.ai === false
        ? "auto-prove: proving with existing tests only (--no-ai: no test generation)"
        : "auto-prove: driving generate → prove on the top provable targets",
    { current: 6, total: 8 }
  );
  let autoProveResult: AutoProveResult;
  try {
    const scopedFiles = autoProveChangedScope(loadGraph(workspacePaths(root).graphPath), changed, opts.baseRef);
    const runAutoProve = (changedFiles: string[] | undefined): Promise<AutoProveResult> => autoProve(
      root,
      {
        autoLimit: opts.proofLimit ?? opts.autoLimit,
        proof_existing_limit: opts.proofLimit ?? opts.autoLimit ?? loadedRiskConfig.config.proof.attempt_limit,
        proof_gen_limit: loadedRiskConfig.config.proof.baseline_green_target,
        noAuto: opts.noAuto,
        provider: providerOpts.provider,
        model: providerOpts.model,
        modelUse: providerOpts.modelUse,
        prompt_version: opts.promptVersion,
        changedFiles,
        // --no-ai means no model calls anywhere in the run. The generation lane is gated
        // only by a key in the environment, so with a real provider configured it must
        // honor the flag explicitly. Without a key (or with the offline deterministic
        // provider) no model is called anyway and the released no-key path is unchanged.
        existingOnly: startProvesExistingTestsOnly(opts, generationProviderConfigured, deterministicGeneration)
      },
      { ...providerDeps, proveLoop: opProveLoop }
    );
    autoProveResult = await runAutoProve(scopedFiles);
    if (scopedFiles && autoProveResult.attempted === 0 && !opts.baseRef && !opts.noAuto && autoProveResult.status !== "disabled") {
      // An uncommitted working tree implicitly scoped the pass, but nothing in that
      // scope was provable. Fall back to the global top targets instead of reporting
      // "not attempted" for a reason the user cannot see. --base keeps strict scoping.
      warnings.push(`auto-prove: none of the ${scopedFiles.length} uncommitted changed file(s) had a provable target with a linked test; ran the global top targets instead.`);
      autoProveResult = await runAutoProve(undefined);
    } else if (scopedFiles) {
      autoProveResult = { ...autoProveResult, scoped_changed_files: scopedFiles.length };
    }
    for (const skip of autoProveResult.skipped) warnings.push(`auto-prove skipped ${skip.target_symbol ?? skip.title}: ${skip.reason}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    autoProveResult = {
      ran: false,
      status: "no-targets",
      reason: `auto-prove failed but deterministic artifacts are ready: ${reason}`,
      attempted: 0,
      proven: 0,
      needs_setup: [],
      skipped: [],
      generated_files: [],
      attempts: []
    };
    warnings.push(`auto-prove skipped: ${reason}`);
  }

  const generationLimit = Math.max(0, Math.min(50, Math.floor(opts.generateLimit ?? START_GENERATE_RISK_LIMIT)));
  let generationResult: StartGenerationResult = {
    status: "disabled",
    requested: generationLimit,
    generated: 0,
    runnable: 0,
    drafts: 0,
    blockers: {},
    reason: opts.noAuto
      ? "Test generation was disabled by --no-auto."
      : opts.ai === false
        ? "Test generation was disabled by --no-ai."
        : generationLimit === 0
          ? "Test generation budget is 0 (--generate-limit 0)."
          : undefined
  };
  let generationDiagnosticsPath: string | undefined;

  if (!opts.noAuto && opts.ai !== false && generationLimit > 0 && !generationProviderConfigured) {
    generationResult = {
      ...generationResult,
      status: "no_provider",
      reason: noProviderMessage(providerEnv, providerOpts)
    };
    warnings.push(`generate: ${noProviderMessage(providerEnv, providerOpts)}`);
  } else if (!opts.noAuto && generationProviderConfigured && opts.ai !== false && generationLimit > 0) {
    try {
      const graphForGeneration = loadGraph(workspacePaths(root).graphPath);
      const generatedTestsByTarget = new Map<string, GeneratedTest[]>();
      for (const test of graphForGeneration.generated_tests ?? []) {
        const targetId = test.target_symbol_external_id;
        if (!targetId || test.stale === true) continue;
        const tests = generatedTestsByTarget.get(targetId) ?? [];
        tests.push(test);
        generatedTestsByTarget.set(targetId, tests);
      }
      // Draft for the same functions the reports give test slots to (R14 Amendment A1).
      const rankedGenerationGaps = worklistRanking(graphForGeneration, {
        repoRoot: graphForGeneration.workspace.root,
        limit: generationLimit,
        provenIds: provenSymbolIds(graphForGeneration, loadLedger(root))
      });
      const targetPlans = rankedGenerationGaps
        .map((gap) => {
          const existingTests = generatedTestsByTarget.get(gap.id) ?? [];
          return {
            id: gap.id,
            existingTests,
            deficit: Math.max(0, 2 - existingTests.length)
          };
        })
        .filter((target) => target.deficit > 0);
      if (!targetPlans.length) {
        generationResult = {
          ...generationResult,
          status: "no_targets",
          reason: "Every eligible priority flow already has two generated tests."
        };
      } else {
        reportProgress(`generate: filling test gaps for ${targetPlans.length} priority flow(s)`, { current: 6, total: 8 });
        const generatedDrafts: GeneratedTest[] = [];
        const incompleteTargets: string[] = [];
        const diagnosticsStartedAt = deps.clock();
        const flowDiagnostics: StartGenerationFlowDiagnostic[] = [];
        for (const target of targetPlans) {
          let remaining = target.deficit;
          const existingTitles = target.existingTests.map((test) => test.title);
          const flowDiagnostic: StartGenerationFlowDiagnostic = {
            target_symbol_external_id: target.id,
            title: graphForGeneration.nodes.find((node) => node.external_id === target.id)?.title ?? target.id,
            existing_tests_before_run: target.existingTests.length,
            requested_slots: target.deficit,
            attempts: [],
            final_tests: target.existingTests.length,
            remaining_shortfall: target.deficit
          };
          // A provider can return one accepted scenario when two were requested.
          // Make at most one bounded follow-up for the remaining slot, carrying
          // prior titles so the planner cannot silently duplicate the first test.
          for (let attempt = 0; attempt < 2 && remaining > 0; attempt++) {
            const generated = await opGenerate(
              root,
              {
                ...providerOpts,
                target_ids: [target.id],
                limit: remaining,
                pin_unchanged: false,
                existing_generated_test_titles: existingTitles,
                manual_planning_fallback: attempt === 1,
                // The offline deterministic stand-in emits the established v2 scaffold; v5 is
                // a two-phase model planning protocol and must not be selected implicitly for it.
                prompt_version: opts.promptVersion ?? (deterministicGeneration ? "v2" : "v5")
              },
              providerDeps
            );
            const freshForTarget = generated.generated_tests.filter(
              (test) => test.target_symbol_external_id === target.id && !test.pinned
            );
            const manualFallbacks = freshForTarget.filter((test) =>
              test.runnable === false && test.unresolved_reason?.includes("Manual fallback retained")
            ).length;
            flowDiagnostic.attempts.push({
              attempt: attempt + 1,
              provider: generated.model_provider,
              model: generated.model_name,
              requested_slots: remaining,
              persisted_test_intents: freshForTarget.length,
              model_planned_tests: freshForTarget.length - manualFallbacks,
              runnable_tests: freshForTarget.filter((test) => test.runnable !== false).length,
              manual_fallbacks: manualFallbacks,
              missing_evidence: generated.missing_evidence.map((item) => ({
                reason: redactSecrets(item.reason).slice(0, 2_000),
                needed: item.needed.map((needed) => redactSecrets(needed).slice(0, 500))
              })),
              warnings: generated.warnings.map((warning) => redactSecrets(warning).slice(0, 2_000))
            });
            generatedDrafts.push(...freshForTarget);
            warnings.push(...generated.warnings.map((w) => `generate: ${w}`));
            if (freshForTarget.length === 0) continue;
            existingTitles.push(...freshForTarget.map((test) => test.title));
            remaining = Math.max(0, remaining - freshForTarget.length);
          }
          if (remaining > 0) incompleteTargets.push(target.id);
          flowDiagnostic.final_tests = target.existingTests.length + target.deficit - remaining;
          flowDiagnostic.remaining_shortfall = remaining;
          flowDiagnostics.push(flowDiagnostic);
        }
        const blockers: Partial<Record<GeneratedDraftBlocker, number>> = {};
        for (const draft of generatedDrafts.filter((test) => test.runnable === false)) {
          const blocker = classifyGeneratedDraftBlocker(draft.unresolved_reason);
          blockers[blocker] = (blockers[blocker] ?? 0) + 1;
        }
        const runnable = generatedDrafts.filter((test) => test.runnable !== false).length;
        const shortfallReason = incompleteTargets.length
          ? `${incompleteTargets.length} priority flow(s) remain below two generated tests because the provider returned no additional accepted distinct scenario.`
          : undefined;
        generationResult = {
          status: generatedDrafts.length === 0
            ? "no_results"
            : generatedDrafts.some((test) => test.runnable === false) || incompleteTargets.length > 0
              ? "completed_with_blockers"
              : "completed",
          requested: targetPlans.length,
          generated: generatedDrafts.length,
          runnable,
          drafts: generatedDrafts.length - runnable,
          blockers,
          ...(generatedDrafts.length === 0
            ? { reason: shortfallReason ?? "The provider returned no generated-test drafts for the selected risk targets." }
            : shortfallReason
              ? { reason: shortfallReason }
            : {})
        };
        if (generationResult.reason) warnings.push(`generate: ${generationResult.reason}`);
        const diagnostics: StartGenerationDiagnostics = {
          schema_version: 1,
          started_at: diagnosticsStartedAt,
          completed_at: deps.clock(),
          expected_flows: rankedGenerationGaps.length,
          expected_tests_per_flow: 2,
          persisted_test_intents_this_run: generatedDrafts.length,
          model_planned_tests_this_run: generatedDrafts.filter((test) =>
            !test.unresolved_reason?.includes("Manual fallback retained")
          ).length,
          manual_fallbacks_this_run: generatedDrafts.filter((test) =>
            test.unresolved_reason?.includes("Manual fallback retained")
          ).length,
          flows: flowDiagnostics,
          // F3a: every model call of this run so far (AI links and flows, proof drafting, test drafting).
          model_usage: modelUsageSoFar()
        };
        generationDiagnosticsPath = join(root, WORKSPACE_DIR, "generation-diagnostics.json");
        try {
          writeFileAtomic(generationDiagnosticsPath, JSON.stringify(diagnostics, null, 2) + "\n");
        } catch (error) {
          generationDiagnosticsPath = undefined;
          warnings.push(`generation diagnostics not written: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
        }
      }
    } catch (err) {
      const reason = redactSecrets(err instanceof Error ? err.message : String(err));
      generationResult = {
        ...generationResult,
        status: "failed",
        reason
      };
      warnings.push(`generate skipped: ${reason}`);
    }
  }

  try {
    const graphWithGeneration = loadGraph(workspacePaths(root).graphPath);
    if (!graphWithGeneration.analysis) throw new Error("analysis metadata is missing after analyze");
    saveGraph(workspacePaths(root).graphPath, {
      ...graphWithGeneration,
      updated_at: deps.clock(),
      analysis: {
        ...graphWithGeneration.analysis,
        start_generation: generationResult
      }
    });
  } catch (error) {
    warnings.push(`generation outcome not persisted: ${error instanceof Error ? error.message : String(error)}`);
  }

  // G1: persist the distilled, already-redacted attempt classifications so
  // `opro doctor --proof` and standalone report regens can explain blockers
  // after this process exits. Sidecar only — never read by the oracle, RTM,
  // or ledger paths; a write failure must never fail start.
  try {
    writeProofAttempts(
      root,
      distillProofAttempts(autoProveResult, {
        generatedAt: deps.clock(),
        graph: loadGraph(workspacePaths(root).graphPath)
      })
    );
  } catch (error) {
    warnings.push(`proof-attempts sidecar not written: ${error instanceof Error ? error.message : String(error)}`);
  }

  let coverageReport: string | undefined;
  try {
    reportProgress("artifacts: writing coverage report", { current: 6, total: 8 });
    coverageReport = opCoverageReport(root, `${WORKSPACE_DIR}/COVERAGE_REPORT.md`).coverage_report_path;
  } catch (error) {
    warnings.push(`coverage report not written: ${error instanceof Error ? error.message : String(error)}`);
  }

  let coverageHtml: string | undefined = staticSnapshot.behaviorCoveragePath;
  let finalReportWritten = false;
  try {
    reportProgress("artifacts: writing behavior coverage view", { current: 7, total: 8 });
    // Forward THIS-RUN dynamic-proof outcome so the report can name the dominant setup/runnability
    // block reason when 0 behaviors closed (metadata only; mints nothing, changes no tier count).
    const dynForReport: DynamicProofReportInput = {
      attempted: autoProveResult.attempted,
      proven: autoProveResult.proven,
      status: autoProveResult.status,
      reason: autoProveResult.reason,
      ...(autoProveResult.scoped_changed_files !== undefined ? { scopedChangedFiles: autoProveResult.scoped_changed_files } : {}),
      needsSetup: autoProveResult.needs_setup
        .filter((a) => !a.deduped)
        .map((a) => ({ category: a.category, reason: a.reason }))
    };
    // Item 48: this run's own outputs, for the summary's "By hand" line (only start passes them).
    const byHand: ByHandRun = {
      attempts: autoProveResult.attempts,
      drafts: generationResult.status === "disabled" ? 0 : generationResult.generated,
      staticOnly
    };
    coverageHtml = opBehaviorCoverageHtml(root, `${WORKSPACE_DIR}/behavior-coverage.html`, dynForReport, { runReason, byHand }).behavior_coverage_path;
    finalReportWritten = true;
  } catch (error) {
    warnings.push(`behavior coverage view not written: ${error instanceof Error ? error.message : String(error)}`);
  }

  reportProgress("artifacts: writing RTM", { current: 8, total: 8 });
  const rtm = opRtm(root, { format: "md", baseRef: opts.baseRef, limit: START_RTM_LIMIT });
  const finalGraph = loadGraph(workspacePaths(root).graphPath);
  const aiLinked = summarizeAiLinks(finalGraph);

  const finalAnalyze: AnalyzeSummary = {
    ...analyze,
    analysis: finalGraph.analysis ?? analyze.analysis,
    candidate_relationships_count: finalGraph.candidate_edges.length,
    ai_linked: aiLinked,
    test_links: testLinksSummary(finalGraph)
  };
  reportProgress("artifacts: selecting gap targets", { current: 8, total: 8 });
  const gaps = opGaps(root, { limit: 10 });

  const nextActions: string[] = [];
  if (coverageHtml) nextActions.push(`Open ${coverageHtml} for the behavior report (codebase, behaviors, composed flows, priority risks).`);
  // Auto-prove summary: "auto-proved M of N attempted" + needs_setup/skipped reasons + files.
  if (autoProveResult.status === "skipped-no-key") {
    nextActions.push(autoProveResult.reason ?? NO_KEY_MESSAGE);
  } else if (autoProveResult.status === "disabled") {
    nextActions.push("Dynamic proof was not attempted (--no-auto); run without it to auto-mint Proven from generated tests. Static mapping and links are unaffected.");
  } else if (autoProveResult.ran) {
    nextActions.push(`Dynamic proof: attempted the top ${autoProveResult.attempted} target(s); ${autoProveResult.proven} proven. Static breadth (behaviors, flows, links) is mapped regardless.`);
    if (autoProveResult.proven === 0) {
      const allEnvironmentUnavailable = autoProveResult.attempts.length > 0
        && autoProveResult.attempts.every((attempt) => attempt.category === "environment_unavailable" || attempt.category === "collection_error");
      if (allEnvironmentUnavailable) {
        nextActions.push("Proof not run: test environment could not be started (see ledger)");
      }
      const dom = dominantBlockReason(autoProveResult.needs_setup);
      if (dom) nextActions.push(`Dynamic proof closed 0: blocked because ${dom.label} (${dom.count}/${dom.total}). ${blockedRunMeaning(dom.category)} Static links are still shown.`);
    }
    for (const file of autoProveResult.generated_files) nextActions.push(`Auto-prove wrote generated test: ${file}`);
    for (const attempt of autoProveResult.needs_setup) nextActions.push(`Auto-prove needs setup for ${attempt.target_symbol} (${attempt.test_path}): ${attempt.reason ?? "baseline/setup did not run"}.`);
    // Fix 2: the existing-tests lane ran without a key but minted 0 Proven (all survived) —
    // still surface the add-a-key guidance, since a key would unlock the generation lane.
    // (`reason` is a no-key message only on the no-key path; when tests ran it says drafting, not proof, was skipped.)
    if (autoProveResult.proven === 0 && isNoKeyMessage(autoProveResult.reason)) nextActions.push(autoProveResult.reason!);
  }
  if (rtm.summary.total > 0 && rtm.summary.proven === 0) {
    nextActions.push(
      "Proven is 0 because no dynamic proof has closed yet; this is expected after analyze-only. In a coding agent, generate a test for the top gap and follow the returned prove_run/prove_loop handoff to mint Proven through the dynamic oracle."
    );
  }
  nextActions.push(
    rtm.rows.length < rtm.summary.total
      ? `Share ${rtm.rtm_path} as the capped deterministic traceability matrix (${rtm.rows.length}/${rtm.summary.total} rows).`
      : `Share ${rtm.rtm_path} as the deterministic traceability matrix.`
  );
  if (rtm.rows.length < rtm.summary.total) nextActions.push("For full machine-readable RTM, run `opro rtm --format json --out .orangepro/rtm-full.json`; avoid opening full Markdown on very large repos.");
  if (changed.status === "ok" && changed.affected_behaviors.length > 0) {
    nextActions.push(`In your coding agent, call orangepro_generate_tests with base_ref=${changed.base_ref}; write runnable tests, then follow each returned handoff: call orangepro_prove with returned prove_run args when present for public Proven, otherwise record_run is static diagnostics only.`);
  } else if (gaps.gaps.length > 0) {
    nextActions.push(`In your coding agent, call orangepro_generate_tests for ${gaps.gaps[0].external_id}; write runnable tests, then follow each returned handoff: call orangepro_prove with returned prove_run args when present for public Proven, otherwise record_run is static diagnostics only.`);
  } else {
    nextActions.push("No deterministic gap target was found; inspect the RTM and graph before generating tests.");
  }
  if (aiLinks.status === "skipped") nextActions.push(aiLinks.reason ?? "AI grounding was skipped.");
  if (aiLinks.status === "failed") nextActions.push(`AI grounding failed but deterministic artifacts are ready: ${aiLinks.reason}`);
  if (aiFlows.status === "applied") nextActions.push("Review the AI-suggested flows section in the behavior report; these are candidate chains to verify, not evidence.");
  if (aiFlows.status === "failed") nextActions.push(`AI candidate flows failed but deterministic artifacts are ready: ${aiFlows.reason}`);

  const result: StartResult = {
    scope,
    analyze: finalAnalyze,
    ai_links: aiLinks,
    ai_flows: aiFlows,
    ai_linked: aiLinked,
    behavior_coverage_path: coverageHtml,
    coverage_report_path: coverageReport,
    generation_diagnostics_path: generationDiagnosticsPath,
    rtm,
    changed,
    gaps,
    auto_prove: autoProveResult,
    generation: generationResult,
    next_actions: nextActions,
    agent_workflow: AGENT_RUN_WORKFLOW,
    grounding_contract: GROUNDING_CONTRACT,
    warnings,
    reuse: { status: "full", reason: runReason }
  };
  const addonUsed = addonProvenance();
  if (addonUsed) result.addon = { ...addonUsed, ...(addonCoverage?.files.length ? { supplied_coverage_files: addonCoverage.files } : {}) };
  if (finalReportWritten) saveStartForReuse(root, reuseInput, result, deps);
  // Add-on: sent only when the user asked for an upload. A failure is a warning, never an error.
  const upload = await publishRun(root, scanRoot, workspacePaths(root).dir, readdirSync(workspacePaths(root).dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort(), providerEnv);
  if (upload) {
    const named = addonProvenance();
    if (named) result.addon = { ...result.addon, ...named, upload };
    if (!upload.ok) warnings.push("pro add-on: the upload did not succeed.");
  }
  return result;
}

// ── Reuse an unchanged run (R14 §5) ──

const LAST_START_FILE = "last-start.json";
const LAST_START_SCHEMA = 1;
/** Versions that change findings for the same code; a change forces a full run. */
const START_ANALYSIS_VERSIONS = [ANALYZER_VERSION, ORS_VERSION, PROOF_ORACLE_VERSION, LOCAL_GRAPH_SCHEMA_VERSION, `report-data.v${REPORT_DATA_VERSION}`];

type RunKeyInput = Parameters<typeof computeRunKey>[0];

function startRunKeyInput(root: string, scanRoot: string, opts: StartOptions, providerOpts: ProviderOverride, providerEnv: NodeJS.ProcessEnv, deps: OperationDeps): RunKeyInput {
  // Only the options that change what start produces; never a key or a secret.
  const flags: Record<string, unknown> = {
    source: opts.source ? resolve(opts.source) : undefined,
    baseRef: opts.baseRef,
    includeMarkdown: opts.includeMarkdown,
    generateCoverage: opts.generateCoverage,
    ai: opts.ai,
    aiAll: opts.aiAll,
    aiFlows: opts.aiFlows,
    autoLimit: opts.autoLimit,
    proofLimit: opts.proofLimit,
    generateLimit: opts.generateLimit,
    noAuto: opts.noAuto,
    promptVersion: opts.promptVersion,
    provider: providerOpts.provider,
    model: providerOpts.model,
    // Absent unless on, so the key of every other run is unchanged.
    staticOnly: isStaticOnly(providerEnv) || undefined
  };
  const providerConfigured =
    deps.aiProvider !== undefined ||
    allowedProviderConfig(providerEnv, providerOpts).config !== null ||
    /^(1|true|yes)$/i.test(String(providerEnv.ORANGEPRO_ALLOW_DETERMINISTIC ?? ""));
  return {
    root,
    scanRoot,
    flags,
    providerConfigured,
    env: providerEnv,
    analysisVersions: START_ANALYSIS_VERSIONS,
    renderer: REPORT_RENDERER_VERSION,
    tool: ORANGEPRO_VERSION
  };
}

interface LastStart {
  schema: typeof LAST_START_SCHEMA;
  result: StartResult;
}

function readLastStart(workspaceDir: string): LastStart | null {
  try {
    const parsed = JSON.parse(readFileSync(join(workspaceDir, LAST_START_FILE), "utf8")) as Partial<LastStart>;
    return parsed.schema === LAST_START_SCHEMA && parsed.result && typeof parsed.result === "object" ? (parsed as LastStart) : null;
  } catch {
    return null;
  }
}

/** A drafting failure the provider may not repeat (no credits, rate limit) is retried. */
function startGenerationPending(generation: StartGenerationResult | undefined): boolean {
  if (!generation) return false;
  if (generation.status === "failed") return true;
  return /\b429\b|credit|quota|rate.?limit|timed? ?out|ECONN|network/i.test(generation.reason ?? "");
}

function startReuseDecision(root: string, opts: StartOptions, input: RunKeyInput): { decision: ReuseDecision; current: RunKeyParts | null } {
  const workspaceDir = join(root, WORKSPACE_DIR);
  let current: RunKeyParts | null = null;
  try {
    current = opts.fresh ? null : computeRunKey(input);
  } catch {
    current = null;
  }
  const previous = readRunKey(workspaceDir);
  const last = readLastStart(workspaceDir);
  const outputsPresent =
    last !== null &&
    graphExists(root) &&
    existsSync(join(workspaceDir, "behavior-coverage.html")) &&
    readReportModel(join(workspaceDir, REPORT_DATA_FILE)) !== null;
  const decision = decideReuse({
    previous,
    current,
    ...(opts.fresh ? { fresh: true } : {}),
    outputsPresent,
    generationPending: startGenerationPending(last?.result.generation)
  });
  return { decision, current };
}

function reuseStart(root: string, decision: Extract<ReuseDecision, { kind: "reuse" }>, deps: OperationDeps): StartResult | null {
  const workspaceDir = join(root, WORKSPACE_DIR);
  const last = readLastStart(workspaceDir);
  if (!last) return null;
  const now = deps.clock();
  const previousGeneratedAt = decision.previous.generated_at;
  let rendered: ReturnType<typeof rerenderSavedReports>;
  try {
    rendered = rerenderSavedReports(root, `${WORKSPACE_DIR}/behavior-coverage.html`, { at: now, previousGeneratedAt, rerendered: decision.rerender });
  } catch {
    return null;
  }
  if (!rendered) return null;
  try {
    writeRunKey(workspaceDir, { ...decision.previous, renderer: REPORT_RENDERER_VERSION, tool: ORANGEPRO_VERSION, checked_at: now });
  } catch {
    // the next run checks again
  }
  const line = rendered.model.checked?.text ?? `Nothing changed since the report of ${previousGeneratedAt}.`;
  reportProgress("start: nothing changed since the last run; reports reused (use --fresh to run in full)", { current: 8, total: 8 });
  return {
    ...last.result,
    behavior_coverage_path: rendered.behavior_coverage_path,
    next_actions: [`${line} No analysis, proof or model call ran. Run with --fresh to analyse again anyway.`, ...last.result.next_actions],
    unchanged_since: previousGeneratedAt,
    reuse: { status: "reused", unchanged_since: previousGeneratedAt, checked_at: now, rerendered: decision.rerender }
  };
}

/** After a full run: the key of what it saw (after its own writes) and its result. */
function saveStartForReuse(root: string, input: RunKeyInput, result: StartResult, deps: OperationDeps): void {
  const workspaceDir = join(root, WORKSPACE_DIR);
  try {
    const parts = computeRunKey(input);
    if (!parts) return;
    const generatedAt = readReportModel(join(workspaceDir, REPORT_DATA_FILE))?.generatedAt ?? deps.clock();
    writeFileAtomic(join(workspaceDir, LAST_START_FILE), `${JSON.stringify({ schema: LAST_START_SCHEMA, result })}\n`);
    writeRunKey(workspaceDir, { ...parts, schema: 1, generated_at: generatedAt, checked_at: generatedAt });
  } catch {
    // reuse is an optimisation; a run never fails over it
  }
}

const NO_PROVIDER_MESSAGE =
  'No model provider configured. Set OPENAI_API_KEY (or OLLAMA_BASE_URL / ANTHROPIC_API_KEY) in your shell environment, or in the env block of your MCP client\'s config, to generate with your own model (OrangePro reads no .env file), or pass provider="deterministic" (or set ORANGEPRO_ALLOW_DETERMINISTIC=1) to use the offline deterministic stand-in. No tests were generated.';
/** No provider configured, or one configured and model use off: say which. */
function noProviderMessage(env: NodeJS.ProcessEnv, opts: ProviderOverride): string {
  return allowedProviderConfig(env, opts).blocked ? MODEL_USE_OFF_LINE : NO_PROVIDER_MESSAGE;
}
const START_RTM_LIMIT = 500;
const START_GENERATE_RISK_LIMIT = 20;

const EMPTY_EVIDENCE_SUMMARY: EvidenceSummary = {
  tests: 0,
  tests_with_proof: 0,
  tests_without_validated_evidence: 0,
  invalid_citations: 0
};

/**
 * Resolve the generation provider per the BYOK contract. Returns null when no
 * provider/key is configured and the deterministic stand-in was not opted into,
 * so callers can surface NO_PROVIDER_MESSAGE instead of silently degrading.
 */
function resolveGenerationProvider(env: NodeJS.ProcessEnv, opts: ProviderOverride): ModelProvider | null {
  if (opts.provider === "deterministic") return new DeterministicProvider();
  const cfg = allowedProviderConfig(env, { provider: opts.provider, model: opts.model, modelUse: opts.modelUse }).config;
  if (cfg) return buildProvider(cfg);
  if (/^(1|true|yes)$/i.test(String(env.ORANGEPRO_ALLOW_DETERMINISTIC ?? ""))) return new DeterministicProvider();
  return null;
}

export async function opGenerate(
  root: string,
  opts: GenerateOptions & ProviderOverride = {},
  deps: OperationDeps = defaultDeps()
): Promise<GenerateSummary & WithModelUsage> {
  return withModelUsage(root, "generate", () => opGenerateRun(root, opts, deps));
}

async function opGenerateRun(
  root: string,
  opts: GenerateOptions & ProviderOverride = {},
  deps: OperationDeps
): Promise<GenerateSummary> {
  const paths = workspacePaths(root);
  const graph = loadGraph(paths.graphPath);

  // BYOK contract: real customer generation uses their own key/local model, read from the
  // process environment only (the shell, or an MCP client's config env), never from a .env file.
  // The offline deterministic stand-in is opt-in only; otherwise return setup guidance
  // instead of silently degrading.
  const providerEnv = deps.env ?? process.env;
  const provider = deps.aiProvider ?? resolveGenerationProvider(providerEnv, opts);
  if (!provider) {
    return {
      run_id: null,
      model_provider: "none",
      model_name: "none",
      generated_tests: [],
      evidence: [],
      evidence_summary: EMPTY_EVIDENCE_SUMMARY,
      missing_evidence: [],
      warnings: [noProviderMessage(providerEnv, opts)],
      wrote_repo_files: false
    };
  }
  const reader = fileReaderFor(graph.workspace.root);

  const result = await generateTests(
    graph,
    {
      target_ids: opts.target_ids,
      framework: opts.framework,
      limit: opts.limit,
      input_mode: opts.input_mode,
      prompt_version: opts.prompt_version,
      existing_generated_test_titles: opts.existing_generated_test_titles,
      manual_planning_fallback: opts.manual_planning_fallback,
      // Persisting lane: a runnable draft for an unchanged target is reused as-is
      // rather than re-bought from the model on every run.
      pin_unchanged: opts.pin_unchanged ?? true,
      static_only: opts.static_only ?? isStaticOnly(providerEnv)
    },
    provider,
    reader,
    deps.clock
  );

  // Pinned drafts are already IN graph.generated_tests — appending them again
  // would duplicate a draft on every generation of an unchanged target.
  const freshTests = result.generated_tests.filter((t) => !t.pinned);
  if (result.run && freshTests.length) {
    const next: LocalGraph = {
      ...graph,
      generation_runs: [...graph.generation_runs, result.run],
      generated_tests: [...graph.generated_tests, ...freshTests],
      updated_at: deps.clock()
    };
    saveGraph(paths.graphPath, next);
    // Keep the behavior report in sync with the freshly persisted generated
    // tests immediately. A later analyze/start preserves them only while their
    // exact target fingerprint remains current. Display-only refresh; a render
    // failure must never fail generate.
    try {
      opBehaviorCoverageHtml(root, `${WORKSPACE_DIR}/behavior-coverage.html`, undefined, { persistBaseline: false });
    } catch {
      /* best-effort report refresh */
    }
  }

  // Validate each test's grounding citations against the graph the tests cite.
  // This is the keyless grounding contract: provenance must be verifiable, and a
  // test that cites nothing resolvable is surfaced loudly, not returned as success.
  const { per_test, summary } = summarizeTestEvidence(graph, result.generated_tests);
  const warnings = [...result.warnings];
  if (summary.tests_without_validated_evidence > 0) {
    warnings.push(
      `${summary.tests_without_validated_evidence} generated test(s) cite no evidence that resolves to the local graph — provenance unverified.`
    );
  }

  return {
    run_id: result.run?.run_id ?? null,
    model_provider: provider.providerName,
    model_name: provider.modelName,
    generated_tests: result.generated_tests,
    evidence: per_test,
    evidence_summary: summary,
    missing_evidence: result.missing_evidence,
    warnings,
    wrote_repo_files: false
  };
}

/**
 * Run BOTH arms — prompt-only baseline vs Local KG (graph-grounded) — with the
 * SAME model and the SAME (kit default) system prompt via the single-call path, so
 * both arms emit runnable framework code (the only difference is KG injection).
 * Score them across four dimensions and return the side-by-side comparison.
 * Non-persisting testing view: it does not write generation runs into the graph.
 */
export async function opCompare(
  root: string,
  opts: GenerateOptions & ProviderOverride = {},
  deps: OperationDeps = defaultDeps()
): Promise<GenerateComparison & WithModelUsage> {
  return withModelUsage(root, "compare", () => opCompareRun(root, opts, deps));
}

async function opCompareRun(
  root: string,
  opts: GenerateOptions & ProviderOverride = {},
  deps: OperationDeps
): Promise<GenerateComparison> {
  const graph = loadGraph(workspacePaths(root).graphPath);
  const provider = resolveGenerationProvider(deps.env, opts);
  const ZERO: CompareDimensions = { completeness: 0, context_awareness: 0, accuracy: 0, domain_specificity: 0 };
  const ZERO_METRICS: CompareMetrics = {
    tests: 0,
    concrete_assertions_avg: 0,
    traceability_refs: 0,
    weak_evidence_disclosed: 0,
    smoke_only: 0
  };
  const emptyArm = (): GenerateComparisonArm => ({ generated_tests: [], missing_evidence: [], warnings: [], run_hints: [] });
  if (!provider) {
    return {
      model_provider: "none",
      model_name: "none",
      system_prompt_source: "kit_default",
      scoring_method: "heuristic",
      baseline: emptyArm(),
      grounded: emptyArm(),
      scores: { baseline: ZERO, grounded: ZERO },
      matrix: { baseline: ZERO_METRICS, grounded: ZERO_METRICS },
      warnings: [noProviderMessage(deps.env ?? process.env, opts)],
      wrote_repo_files: false
    };
  }
  const reader = fileReaderFor(graph.workspace.root);
  // Both arms use the SAME single-call generation with the SAME (kit) system
  // prompt; the ONLY difference is whether Local KG evidence is injected
  // (graph_grounded) vs not (raw_prompt). Both arms emit RUNNABLE framework code,
  // so a tester can run AND compare the actual scripts side by side.
  const shared = { target_ids: opts.target_ids, framework: opts.framework, limit: opts.limit };
  const baseline = await generateTests(graph, { ...shared, input_mode: "raw_prompt" }, provider, reader, deps.clock);
  const grounded = await generateTests(graph, { ...shared, input_mode: "graph_grounded", prompt_version: opts.prompt_version }, provider, reader, deps.clock);


  // Score holistically — the arms produce different test cases, so never per-test.
  // Use the LLM judge when a real model is configured; fall back to the deterministic
  // heuristic offline so the comparison still runs with no key.
  const oracle = buildOracle(graph);
  const haveTests = baseline.generated_tests.length > 0 || grounded.generated_tests.length > 0;
  const judged =
    provider.providerName !== "deterministic" && haveTests
      ? await judgeComparison(
        provider,
        buildJudgeContext(graph, grounded.generated_tests),
        baseline.generated_tests.map((t) => t.body).join("\n\n"),
        grounded.generated_tests.map((t) => t.body).join("\n\n")
      )
      : null;
  let scores: { baseline: CompareDimensions; grounded: CompareDimensions };
  let scoring_method: "llm_judge" | "heuristic";
  let rationale: string | undefined;
  if (judged) {
    scores = { baseline: judged.baseline, grounded: judged.grounded };
    scoring_method = "llm_judge";
    rationale = judged.rationale;
  } else {
    scores = {
      baseline: scoreArm(baseline.generated_tests, oracle),
      grounded: scoreArm(grounded.generated_tests, oracle)
    };
    scoring_method = "heuristic";
  }

  const matrix = {
    baseline: armMetrics(baseline.generated_tests, oracle),
    grounded: armMetrics(grounded.generated_tests, oracle)
  };

  return {
    model_provider: provider.providerName,
    model_name: provider.modelName,
    system_prompt_source: "kit_default",
    scoring_method,
    ...(rationale ? { rationale } : {}),
    baseline: {
      generated_tests: baseline.generated_tests,
      missing_evidence: baseline.missing_evidence,
      warnings: baseline.warnings,
      run_hints: runnableRunHintsFor(baseline.generated_tests, graph.workspace.root)
    },
    grounded: {
      generated_tests: grounded.generated_tests,
      missing_evidence: grounded.missing_evidence,
      warnings: grounded.warnings,
      run_hints: runnableRunHintsFor(grounded.generated_tests, graph.workspace.root)
    },
    scores,
    matrix,
    // Both arms share the same target-selection warnings (e.g. "no behavior
    // anchors"), so dedupe instead of emitting each one twice.
    warnings: [...new Set([...baseline.warnings, ...grounded.warnings])],
    wrote_repo_files: false
  };
}

/**
 * Write a fresh A/B comparison report (Markdown + JSON) into the workspace's
 * .orangepro/ dir. Overwritten on every run. Local testing artifact only — not the
 * evidence pack, never uploaded.
 */
export function writeCompareReport(
  root: string,
  cmp: GenerateComparison,
  deps: OperationDeps = defaultDeps()
): {
  report_path: string;
  report_json_path: string;
  local_kg_tests_path: string;
  baseline_tests_path: string;
  local_kg_json_path: string;
  baseline_json_path: string;
} {
  const dir = dirname(workspacePaths(root).graphPath);
  const now = deps.clock();
  // Per-arm extensions: an arm whose bodies carry JSX gets .tsx (JSX in .ts is a TS error).
  const fw = compareTestsFramework(cmp);
  const groundedExt = testsFileExt(fw, cmp.grounded.generated_tests.map((t) => t.body));
  const baselineExt = testsFileExt(fw, cmp.baseline.generated_tests.map((t) => t.body));
  const names = {
    localKgTests: testsArtifactName("compare-tests.local-kg", groundedExt),
    baselineTests: testsArtifactName("compare-tests.baseline", baselineExt),
    localKgJson: "compare-tests.local-kg.json",
    baselineJson: "compare-tests.baseline.json"
  };
  const report_path = join(dir, "compare-report.md");
  const report_json_path = join(dir, "compare-report.json");
  const local_kg_tests_path = join(dir, names.localKgTests);
  const baseline_tests_path = join(dir, names.baselineTests);
  const local_kg_json_path = join(dir, names.localKgJson);
  const baseline_json_path = join(dir, names.baselineJson);
  // Per-arm test files are the durable artifacts (run + compare each arm); the
  // Markdown report is a slim pointer + scores. Atomic writes so a background
  // poller reading these never sees a half-written file.
  writeFileAtomic(local_kg_tests_path, renderArmTestsFile(cmp, "grounded", now));
  writeFileAtomic(baseline_tests_path, renderArmTestsFile(cmp, "baseline", now));
  writeFileAtomic(local_kg_json_path, renderArmTestsJson(cmp, "grounded", now));
  writeFileAtomic(baseline_json_path, renderArmTestsJson(cmp, "baseline", now));
  writeFileAtomic(report_path, renderCompareReportMarkdown(cmp, now, names));
  writeFileAtomic(report_json_path, JSON.stringify(cmp, null, 2));
  return {
    report_path,
    report_json_path,
    local_kg_tests_path,
    baseline_tests_path,
    local_kg_json_path,
    baseline_json_path
  };
}

export function opExplain(root: string, testId: string): ExplainResult {
  return explainTest(loadGraph(workspacePaths(root).graphPath), testId);
}

export function opExport(
  root: string,
  outputPath: string,
  opts: { include_generated_bodies?: boolean; graph_html?: boolean } = {},
  deps: OperationDeps = defaultDeps()
): ExportResult {
  const graph = loadGraph(workspacePaths(root).graphPath);
  const score = scoreGraph(graph);
  const pack = buildPack(graph, score, { include_generated_bodies: opts.include_generated_bodies ?? false }, deps.clock);
  const validation = validatePack(pack);

  const packPath = resolve(root, outputPath);
  writeFileSync(packPath, JSON.stringify(pack, null, 2) + "\n", "utf8");

  const summaryPath = packPath.replace(/\.json$/i, "") + ".md";
  writeFileSync(summaryPath, packToMarkdown(pack, graph.analysis), "utf8");

  const result: ExportResult = { pack_path: packPath, summary_path: summaryPath, validation };
  if (opts.graph_html) {
    const htmlPath = packPath.replace(/\.json$/i, "") + ".html";
    writeFileSync(htmlPath, renderVizHtml(buildVizPayload(graph, score, loadLedger(root))), "utf8");
    result.graph_html_path = htmlPath;
  }
  return result;
}

/** Write the self-contained offline evidence-graph explorer (metadata only). */
export function opGraphHtml(root: string, outputPath = "orangepro-graph.html"): { graph_html_path: string } {
  const graph = loadGraph(workspacePaths(root).graphPath);
  const html = renderVizHtml(buildVizPayload(graph, scoreGraph(graph), loadLedger(root)));
  const htmlPath = resolve(root, outputPath);
  writeFileSync(htmlPath, html, "utf8");
  return { graph_html_path: htmlPath };
}

/**
 * Write both reports, the tests spreadsheet and the saved report data (R14).
 *
 * The detailed report (`outputPath`) and the one-page summary next to it
 * (`short_<name>`) render from one ReportModel. The model is saved as
 * `.orangepro/report-data.json` on a final write, so the next run can compare with
 * it ("since the last report") or, when nothing changed, re-render from it without
 * analysing anything. `.orangepro/tests.csv` holds every test slot.
 */
export function opBehaviorCoverageHtml(
  root: string,
  outputPath = "orangepro-behavior-coverage.html",
  dynamicProof?: DynamicProofReportInput,
  options: ReportWriteOptions = {}
): ReportWriteResult {
  // The report data and the worklist rank the same graph several times; rank it once.
  return withRankingCache(() => writeBehaviorReports(root, outputPath, dynamicProof, options));
}

interface ReportWriteOptions {
  persistBaseline?: boolean;
  feedbackInvite?: boolean;
  runReason?: string;
  /** M2: where finished proof runs are read from (default: the workspace's proof-runs). */
  proofRunsDir?: string;
  /** M2: where tests.csv goes (default: the workspace folder). */
  csvPath?: string;
  /** M2: also write the report data here, whatever persistBaseline says (an artifact folder). */
  dataPath?: string;
  /** Item 48: only `opro start`'s last report write sets this, from that run's own outputs. */
  byHand?: ByHandRun;
}
interface ReportWriteResult { behavior_coverage_path: string; short_report_path?: string; tests_csv_path?: string; report_data_path?: string }

function writeBehaviorReports(root: string, outputPath: string, dynamicProof: DynamicProofReportInput | undefined, options: ReportWriteOptions): ReportWriteResult {
  const graph = loadGraph(workspacePaths(root).graphPath);
  // Standalone regens have no this-run outcome: fall back to the persisted
  // proof-attempts sidecar ONLY when it anchors to the current graph+commit
  // (stale evidence is dropped — fail closed; display copy only, no tier math).
  const dyn = dynamicProof ?? sidecarDynamicProof(root, graph);
  // Artifacts may be written from a different working directory when callers
  // use `opro start <source>`. Risk scoring must follow the analyzed source
  // root recorded in the graph, never the artifact/output root.
  const ledger = loadLedger(root);
  const build = buildBehaviorReportDataWithGaps(graph, ledger, { repoRoot: graph.workspace.root, dynamicProof: dyn });
  const data = build.data;
  // Feedback links are display-only. The "Did this help?" invitation is claimed only
  // for the final report of a run (an intermediate view is overwritten), at most once
  // per cooldown window, and the preference lives on this machine only.
  try {
    const findings = data.risks.length + (data.worklists?.irreversible?.length ?? 0);
    const feedback = reportFeedback({
      frameworkLabel: data.framework,
      toolVersion: ORANGEPRO_VERSION,
      analysis: graph.analysis,
      behaviorTotal: data.summary.total,
      findings,
      hasPatch: (data.generatedTotal ?? 0) > 0,
      invite: options.feedbackInvite ?? (options.persistBaseline === false ? false : () => claimOutcomeInvitation())
    });
    if (feedback) data.feedback = feedback;
  } catch {
    // feedback links are optional; a report never fails over them
  }
  const htmlPath = resolve(root, outputPath);
  const summaryPath = shortReportPath(htmlPath);
  const workspaceDir = resolve(root, WORKSPACE_DIR);
  mkdirSync(workspaceDir, { recursive: true });
  const dataPath = join(workspaceDir, REPORT_DATA_FILE);
  const csvPath = options.csvPath ?? join(workspaceDir, TESTS_CSV_FILE);
  const ctx = reportContext(graph, ledger);
  const model = buildReportModel({
    graph,
    ledger,
    build,
    repoRoot: graph.workspace.root,
    repoWeb: ctx.repoWeb,
    noun: denominatorNoun(ctx.kinds),
    proofs: ctx.proofs,
    ...(dyn ? { dynamicProof: dyn } : {}),
    generationShortfall: generationShortfall(root),
    ...(data.feedback ? { feedback: data.feedback } : {}),
    previous: readReportModel(dataPath),
    ...(options.runReason ? { runReason: options.runReason } : {}),
    generatedAt: new Date().toISOString(),
    // V3: finished proof runs give rows a patch status; the tiers above are untouched by it.
    patches: loadPatchStatuses(options.proofRunsDir ?? join(workspaceDir, "proof-runs"), graph.workspace.root, dirname(htmlPath)),
    ...(options.byHand ? { byHand: options.byHand } : {}),
    ...(addonProvenance() ? { addon: addonProvenance() } : {}),
    links: { detailed: basename(htmlPath), summary: basename(summaryPath), csv: relative(dirname(htmlPath), csvPath).split(sep).join("/") }
  });
  const written = writeReports(model, htmlPath, summaryPath, csvPath);
  if (options.dataPath) writeFileAtomic(options.dataPath, `${JSON.stringify(model)}\n`);
  let savedData = false;
  if (options.persistBaseline !== false) {
    try {
      writeFileAtomic(dataPath, `${JSON.stringify(model)}\n`);
      savedData = true;
    } catch {
      // the saved data only enables "since" lines and reuse; a report never fails over it
    }
  }
  return {
    behavior_coverage_path: htmlPath,
    ...(written.summary ? { short_report_path: summaryPath } : {}),
    ...(written.csv ? { tests_csv_path: csvPath } : {}),
    ...(savedData ? { report_data_path: dataPath } : {})
  };
}

/**
 * What a run blocked by `category` means (item 8): only a sandbox that could not start is
 * a sandbox setup gap; a compile failure is a compile failure, with its remedy.
 */
export function blockedRunMeaning(category: string): string {
  if (category === "environment_unavailable") return "This is a sandbox setup gap, not a static-test failure.";
  if (category === "go_package_build_failure" || category === "module_not_found") {
    return `The code did not compile in the proof copy: ${PROOF_BLOCKER_GUIDE[category].next_step}`;
  }
  if (category === "timeout") return `The test ran past the time limit, so nothing was measured: ${PROOF_BLOCKER_GUIDE.timeout.next_step}`;
  return "The test could not run in the proof copy; this is not a test result.";
}

/** How many test files call at least one counted function, and how many call none (start result). */
function testLinksSummary(graph: LocalGraph): { test_files: number; linked: number; none: number } {
  const links = testFileLinks(graph);
  return { test_files: links.testFiles, linked: links.linked, none: links.unlinked };
}

/** Both reports and the CSV from one model. Only the detailed report may fail the call. */
export function writeReports(model: ReportModel, htmlPath: string, summaryPath: string, csvPath: string): { summary: boolean; csv: boolean } {
  const csv = testsCsv(model.worklist, { repository: model.repo.name, commit: model.repo.commit, toolVersion: model.tool, generatedAt: model.generatedAt });
  let csvOk = true;
  try {
    writeFileSync(csvPath, csv, "utf8");
  } catch {
    csvOk = false;
  }
  writeFileSync(htmlPath, renderDetailedReport({ model, csv }), "utf8");
  let summaryOk = true;
  try {
    writeFileSync(summaryPath, renderSummaryReport(model), "utf8");
  } catch {
    summaryOk = false;
  }
  return { summary: summaryOk, csv: csvOk };
}

export function readReportModel(dataPath: string): ReportModel | null {
  try {
    const parsed = JSON.parse(readFileSync(dataPath, "utf8")) as unknown;
    return isReportModel(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Re-render both reports from the saved data with a "checked again" line (R14 §5).
 * Null when there is no saved data of the current version.
 */
export function rerenderSavedReports(
  root: string,
  outputPath: string,
  checked: { at: string; previousGeneratedAt: string; rerendered: boolean }
): { behavior_coverage_path: string; short_report_path: string; tests_csv_path: string; model: ReportModel } | null {
  const workspaceDir = resolve(root, WORKSPACE_DIR);
  const dataPath = join(workspaceDir, REPORT_DATA_FILE);
  const saved = readReportModel(dataPath);
  if (!saved) return null;
  const model: ReportModel = { ...saved, checked: { at: checked.at, text: checkedText(checked.previousGeneratedAt, checked.at, checked.rerendered, ORANGEPRO_VERSION, { previous: saved.timeZone }) } };
  const htmlPath = resolve(root, outputPath);
  const summaryPath = shortReportPath(htmlPath);
  const csvPath = join(workspaceDir, TESTS_CSV_FILE);
  writeReports(model, htmlPath, summaryPath, csvPath);
  try {
    writeFileAtomic(dataPath, `${JSON.stringify(model)}\n`);
  } catch {
    // advisory
  }
  return { behavior_coverage_path: htmlPath, short_report_path: summaryPath, tests_csv_path: csvPath, model };
}

/** Per target: the last reason test drafting fell short, from the latest start's diagnostics. */
function generationShortfall(root: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const diag = JSON.parse(readFileSync(join(root, WORKSPACE_DIR, "generation-diagnostics.json"), "utf8")) as {
      flows?: Array<{ target_symbol_external_id?: string; remaining_shortfall?: number; attempts?: Array<{ missing_evidence?: Array<{ reason?: string }>; warnings?: string[] }> }>;
    };
    for (const flow of diag.flows ?? []) {
      if (!flow.target_symbol_external_id || !(Number(flow.remaining_shortfall) > 0)) continue;
      let reason: string | undefined;
      for (const attempt of flow.attempts ?? []) {
        const r = attempt.missing_evidence?.find((m) => m.reason)?.reason ?? attempt.warnings?.find(Boolean);
        if (r) reason = r;
      }
      if (reason) out.set(flow.target_symbol_external_id, reason);
    }
  } catch {
    // no diagnostics: the slot says "not drafted yet"
  }
  return out;
}

/** Proof records, the repository web link and the denominator kinds for the reports. */
function reportContext(graph: LocalGraph, ledger: Ledger): { proofs: ProofRow[]; repoWeb: RepoWeb | null; kinds: { functionLike: number; classes: number; total: number } } {
  const nodes = new Map(graph.nodes.map((n) => [n.external_id, n]));
  const proofs: ProofRow[] = [];
  const repoFiles = Object.keys(graph.manifest?.files ?? {});
  for (const [symbolId, record] of provenLedgerRecords(graph, ledger)) {
    const node = nodes.get(symbolId);
    const cert = record.dynamic_proof;
    // Name the test by its repository path; the runner recorded it relative to its project.
    const test = proofTestLocation(cert?.test_path, cert?.command ?? "", repoFiles);
    const line = node?.properties.start_line;
    proofs.push({
      id: symbolId,
      title: node?.title ?? symbolId.split("#").pop() ?? symbolId,
      file: typeof node?.properties.file === "string" ? node.properties.file : symbolId.replace(/^sym:/, "").split("#")[0] ?? "",
      ...(typeof line === "number" && line > 0 ? { line } : {}),
      // Go records the test as a run pattern (^TestName$); show the name.
      test: (test.testId ?? test.testPath ?? "").replace(/^\^/, "").replace(/\$$/, ""),
      ...(test.testPath && test.testPathResolved ? { testPath: test.testPath } : {})
    });
  }
  proofs.sort((a, b) => a.file.localeCompare(b.file) || a.title.localeCompare(b.title));
  const denominator = graph.nodes.filter((n) => n.kind === "CodeSymbol" && n.denominator_eligible === true);
  const functionLike = denominator.filter((n) => n.properties.symbol_kind === "function" || n.properties.symbol_kind === "method").length;
  let remote: string | null = null;
  try {
    remote = execFileSync("git", ["-C", graph.workspace.root, "config", "--get", "remote.origin.url"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000
    }).trim();
  } catch {
    remote = null;
  }
  return {
    proofs,
    repoWeb: repoWebFromRemote(remote),
    kinds: { functionLike, classes: denominator.filter((n) => n.properties.symbol_kind === "class").length, total: denominator.length }
  };
}

/** Fresh-only sidecar view for report regens; unreadable or stale ⇒ undefined. */
function sidecarDynamicProof(root: string, graph: LocalGraph): DynamicProofReportInput | undefined {
  try {
    const attempts = loadProofAttempts(root);
    if (!attempts || !proofAttemptsFresh(attempts, graph)) return undefined;
    return {
      attempted: attempts.attempted,
      proven: attempts.proven,
      needsSetup: attempts.attempts
        .filter((a) => a.classification === "needs_setup" && !a.deduped)
        .map((a) => ({ category: a.category, reason: a.reason }))
    };
  } catch {
    return undefined;
  }
}

/** Phase 5.2 — write the human-readable COVERAGE_REPORT.md (3-file contract). */
export function opCoverageReport(root: string, outputPath = "COVERAGE_REPORT.md"): { coverage_report_path: string } {
  const graph = loadGraph(workspacePaths(root).graphPath);
  const reportPath = resolve(root, outputPath);
  writeFileSync(reportPath, renderCoverageReport(graph, loadLedger(root)), "utf8");
  return { coverage_report_path: reportPath };
}

export function opUpdate(
  root: string,
  opts: { force_full_rebuild?: boolean } = {},
  deps: OperationDeps = defaultDeps()
): UpdateResult {
  const paths = workspacePaths(root);
  if (!graphExists(root)) {
    opAnalyze(root, {}, deps);
    return { status: "rebuilt", changed_files: 0, updated_entities: 0, stale_generated_tests: 0, warnings: ["No graph existed; performed full analyze."] };
  }

  const old = loadGraph(paths.graphPath);
  const scanRoot = old.workspace.root;
  const extraIgnoreFiles = workspaceIgnoreFiles(root, scanRoot);
  const current = scanFileEntries(scanRoot, extraIgnoreFiles);
  const fresh = computeFreshness(old, current);

  if (opts.force_full_rebuild) {
    const summary = opAnalyze(root, { source: scanRoot }, deps);
    return { status: "rebuilt", changed_files: fresh.changed_files.length, updated_entities: summary.entities_count, stale_generated_tests: 0, warnings: summary.warnings };
  }

  if (fresh.changed_files.length === 0) {
    return { status: "fresh", changed_files: 0, updated_entities: 0, stale_generated_tests: 0, warnings: [] };
  }

  const next = incrementalMerge(
    scanRoot,
    old,
    fresh.changed_files,
    deps.clock(),
    maxFlowsFromEnv(deps.env),
    maxFilesFromEnv(deps.env),
    maxSymbolsFromEnv(deps.env),
    extraIgnoreFiles
  );
  saveGraph(paths.graphPath, next.graph);
  return {
    status: "updated",
    changed_files: fresh.changed_files.length,
    updated_entities: next.updated_entities,
    stale_generated_tests: next.stale_generated_tests,
    warnings: next.warnings
  };
}

function incrementalMerge(
  root: string,
  old: LocalGraph,
  changedFiles: string[],
  now: string,
  maxInferredFlows?: number,
  maxFiles?: number,
  maxSymbols?: number,
  extraIgnoreFiles: string[] = []
): { graph: LocalGraph; updated_entities: number; stale_generated_tests: number; warnings: string[] } {
  const changed = new Set(changedFiles);
  // maxSymbols MUST match the analyze run: a lower cap here would drop live
  // exports beyond it from the fresh scan and mark them stale, silently
  // shrinking the denominator on every `opro update`.
  const freshFragment = analyzeRepo(root, { readContent: true, maxInferredFlows, maxFiles, maxSymbols, extraIgnoreFiles });
  const enrichFragments = collectEnricherFragments(root, [], true, extraIgnoreFiles);
  const repoScopeId = freshFragment.sources[0]?.source_scope_id;

  // Preserve enricher/manual nodes (non-analyzer); fully refresh analyzer nodes from fresh scan.
  const preservedNodes = old.nodes.filter((n) => n.provenance.source_scope_id !== repoScopeId);
  const freshExt = new Set(freshFragment.nodes.map((n) => n.external_id));
  const removedAnalyzer = old.nodes
    .filter((n) => n.provenance.source_scope_id === repoScopeId && !freshExt.has(n.external_id))
    .map((n) => ({ ...n, stale: true }));

  const nodes = dedupeNodesByExternalId([
    ...freshFragment.nodes,
    ...enrichFragments.flatMap((f) => f.nodes),
    ...preservedNodes,
    ...removedAnalyzer
  ]);

  const preservedEdges = old.edges.filter((e) => e.provenance.source_scope_id !== repoScopeId);
  const edges = dedupeById([...freshFragment.edges, ...enrichFragments.flatMap((f) => f.edges), ...preservedEdges]);
  const candidate_edges = dedupeById([
    ...freshFragment.candidate_edges,
    ...enrichFragments.flatMap((f) => f.candidate_edges),
    ...old.candidate_edges.filter((e) => e.provenance?.source_scope_id !== repoScopeId)
  ]);

  // Mark generated tests stale when their grounding touches a changed file.
  let staleCount = 0;
  const generated_tests = old.generated_tests.map((t) => {
    const touches = [...t.grounding.entity_ids, ...t.grounding.source_refs].some((ref) => changed.has(ref));
    if (touches && !t.stale) {
      staleCount++;
      return { ...t, stale: true };
    }
    return t;
  });

  const manifest = buildManifest(freshFragment.file_entries, readGitInfo(gitRunner(root)), now);
  const updatedEntities = freshFragment.nodes.filter((n) => {
    const ref = n.provenance.source_ref;
    return (ref && changed.has(ref)) || changed.has(n.external_id) || (typeof n.properties.file === "string" && changed.has(n.properties.file));
  }).length;

  const prunedEdges = pruneDanglingEdges(nodes, edges);
  const graph: LocalGraph = {
    ...old,
    updated_at: now,
    sources: [...freshFragment.sources, ...enrichFragments.flatMap((f) => f.sources)],
    nodes,
    edges: prunedEdges,
    candidate_edges: pruneDanglingEdges(nodes, candidate_edges),
    generated_tests,
    manifest,
    analysis: {
      ...freshFragment.analysis,
      denominator: denominatorComposition({ nodes }),
      confirmed_by_layer: confirmedCoverageByLayer({ nodes, edges: prunedEdges })
    }
  };
  graph.artifact_identity = artifactIdentityFor(graph, root);
  return { graph, updated_entities: updatedEntities, stale_generated_tests: staleCount, warnings: freshFragment.warnings };
}

const NO_DIFF_GUIDANCE =
  "No changed files found. Run this on a feature branch, pass base_ref, or use the test-gaps tool for baseline opportunities (CLI: opro gaps; MCP: orangepro_find_test_gaps).";

const NO_CODE_CHANGES_GUIDANCE =
  "The diff vs the base ref only touched docs (.md/.txt/etc) — there is no code change to generate tests for. Generate without --base for baseline coverage, or use the test-gaps tool (CLI: opro gaps; MCP: orangepro_find_test_gaps).";

export interface DiffContext {
  status: ChangedStatus;
  base_ref: string;
  changed_files: string[];
  guidance?: string;
}

/**
 * Diff/PR tool-mode contract. Every tool that needs a real change set resolves
 * its diff context here. It NEVER throws and NEVER fabricates impact: when the
 * workspace is not a git repo, the base ref is missing, or there is no diff, it
 * returns a structured guidance status instead. Baseline tools must NOT call it.
 *
 * `base_ref` defaults to `main`. The diff runs from `git merge-base <base> HEAD`
 * to the working tree: the branch's own commits AND uncommitted edits, never
 * upstream churn on the base (falls back to the base tip when no merge-base
 * exists). This diff resolver is read-only: it does not write repo files or upload source.
 */
export function resolveDiffContext(graph: LocalGraph, baseRefInput?: string): DiffContext {
  const scanRoot = graph.workspace.root;
  const git = gitRunner(scanRoot);
  const explicitBase = (baseRefInput && baseRefInput.trim()) || "";
  let base_ref = explicitBase || "main";

  const insideWorkTree = git(["rev-parse", "--is-inside-work-tree"]);
  if (!insideWorkTree || insideWorkTree.trim() !== "true") {
    return {
      status: "not_a_git_repo",
      base_ref,
      changed_files: [],
      guidance:
        "Workspace is not a git repository, so there is no diff to analyze. Use the test-gaps tool for baseline opportunities on the current checkout (CLI: opro gaps; MCP: orangepro_find_test_gaps)."
    };
  }

  // No explicit base (e.g. bare diff / `--changed`): autodetect the default branch
  // so it works on master-default repos too, not just "main".
  if (!explicitBase) {
    for (const cand of ["main", "master"]) {
      if (git(["rev-parse", "--verify", "--quiet", `${cand}^{commit}`])) {
        base_ref = cand;
        break;
      }
    }
  }

  // Peel to a commit (^{commit}) so branches, tags, remotes, and shas all validate
  // uniformly (and annotated tags resolve to their commit). Injection-safe: git
  // args are passed as an array to execFileSync, never a shell string.
  const verified = git(["rev-parse", "--verify", "--quiet", `${base_ref}^{commit}`]);
  if (!verified) {
    return {
      status: "missing_base_ref",
      base_ref,
      changed_files: [],
      guidance: `Base ref '${base_ref}' was not found locally. Pass an existing local ref — a branch (try "master" if this repo does not use "main"), a tag, a commit sha, or a fetched remote like "origin/main" — or use the test-gaps tool for baseline opportunities (CLI: opro gaps; MCP: orangepro_find_test_gaps).`
    };
  }

  // Diff from the MERGE-BASE of base and HEAD to the working tree: the branch's
  // own changes (plus uncommitted edits), never upstream churn. Diffing the base
  // TIP directly counted every file changed ON the base since the branch point as
  // "changed" — on an active repo that flooded --pr targeting with upstream-
  // modified test files (Mattermost dogfood: 513 files / 243 tests reported for a
  // PR whose real diff was 5). Falls back to the base tip when merge-base is
  // unavailable (shallow clone, unrelated histories) — degraded, never fabricated.
  const mergeBase = git(["merge-base", base_ref, "HEAD"])?.trim();
  const diff = git(["diff", "--name-only", mergeBase || base_ref]) ?? "";
  const rules = loadIgnore(scanRoot);
  const allChanged = diff
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((f) => !isPathIgnored(f, rules));

  if (allChanged.length === 0) {
    return { status: "no_diff", base_ref, changed_files: [], guidance: NO_DIFF_GUIDANCE };
  }

  // PR-scoped generation targets REAL code changes only: a docs-only diff
  // (README/.md/.txt/etc) has nothing to test. Drop role 'doc'; keep
  // code/test/config/other so the change set (and the area mapping) is not
  // inflated by documentation edits.
  const changed_files = allChanged.filter((f) => roleOf(f) !== "doc");
  if (changed_files.length === 0) {
    return { status: "no_code_changes", base_ref, changed_files: [], guidance: NO_CODE_CHANGES_GUIDANCE };
  }
  return { status: "ok", base_ref, changed_files };
}

export function opChanged(root: string, baseRef?: string): ChangedResult {
  const graph = loadGraph(workspacePaths(root).graphPath);
  const ctx = resolveDiffContext(graph, baseRef);
  if (ctx.status !== "ok") {
    return {
      status: ctx.status,
      base_ref: ctx.base_ref,
      changed_files: [],
      affected_behaviors: [],
      link_kinds: {},
      affected_tests: [],
      recommended_actions: [],
      guidance: ctx.guidance
    };
  }
  return changedImpact(graph, ctx.changed_files, ctx.base_ref);
}

export { redactSecrets };
