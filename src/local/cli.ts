#!/usr/bin/env node
import { failedOnOriginal } from "./proofDoctor.js";
import { MODEL_USE_ENV, MODEL_USE_OFF_LINE, MODEL_USE_QUESTION, MODEL_USE_QUESTION_SCOPE, needsModelUseQuestion, parseModelUseAnswer, rememberModelUse, rememberedModelUse } from "./modelUse.js";
import { BUILD_HINT } from "./proofReach.js";
import { modelUsageLine } from "./modelUsage.js";
import { parseArgs, collectSetupCommands } from "./cliArgs.js";
import {
  opAnalyze,
  opAiFlows,
  opAiLinks,
  opChanged,
  opCompare,
  opDoctor,
  opProofDoctor,
  opDynamicProof,
  opExplain,
  opGaps,
  opGenerate,
  opGraphHtml,
  opBehaviorCoverageHtml,
  opCoverageReport,
  opInit,
  opProveLoop,
  opRuntimeCoverage,
  opScore,
  opRecordRun,
  opRtm,
  opStats,
  opStatus,
  opUpdate,
  opSetModelDefault,
  opStart,
  getModelDefault,
  resolveDiffTargets,
  resolvePrCheckout,
  writeCompareReport
} from "./operations.js";
import type { GenerateComparison } from "./operations.js";
import { ProofRefusalError, type DynamicProofOptions, type DynamicProofPreview, type DynamicProofResult, type DynamicProofUncredited, type ProveLoopOptions } from "./operations.js";
import type { TargetRecord } from "./contracts/targetRecord.js";
import { dominantBlockReason } from "./viz/behaviorReportData.js";
import { coverageRevealLine } from "./viz/coverageReveal.js";
import { shortReportPath } from "./viz/shortReport.js";
import { autoProve, isNotExercised, isReachUnknown, isRoastSurvivor } from "./autoProve.js";
import type { AutoProveAttempt } from "./autoProve.js";
import { opChangedTargets, renderChangedTargets } from "./changedTargets.js";
import { opProbeFault, ProbeFaultRefusal, renderProbeFault } from "./faultProbe.js";
import { MAX_CANDIDATES, proposeFaults, proposeOracle, renderProposedOracle, sourceRootFor, writeProposedOracle } from "./pluginCalls.js";
import { checkFaultEditInput, type FaultEditInput } from "./contracts/faultRecord.js";
import { opProbeCandidates, renderCandidates, scopeWords, suppliedOracle as suppliedOracleOf } from "./faultCandidates.js";
import { addonStatusFor, addonStatusLine } from "./plugins.js";
import { opTestBrief, opVerifyTest, renderTestBrief, renderVerifyTest } from "./candidateTest.js";
import { opExportTests, renderExportTests } from "./exportTests.js";
import { dockerSystemHost } from "./system/outer.js";
import { opSystemProbe, SystemProbeRefusal, type SystemProbeOptions } from "./system/systemProbe.js";
import { opDraftTest, renderDraftTest } from "./draftTest.js";
import { systemClock } from "./util/time.js";
import { opRecipeDbSqljs } from "./recipe/dbSqljs.js";
import { runExportCli } from "./exportCli.js";
import { startLocalMcpServer } from "./mcp.js";
import { createInterface } from "node:readline/promises";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { selectProviderAndModel, Chooser, Asker, ProviderSelection } from "./interactive.js";
import { resolveProviderConfig } from "./localConfig.js";
import { runnableRunHintsFor, suggestedTestPath, suggestedRunCommand } from "./generate/runHints.js";
import { buildAgentWorkflowPack, normalizeAgentClient, renderAgentWorkflowPack } from "./agentWorkflow.js";
import { preloadTreeSitter } from "./analyze/treeSitter/engine.js";
import { treeSitterLanguages } from "./analyze/treeSitter/languages.js";
import { reportProgress, setProgressReporter } from "./util/progress.js";
import { WORKSPACE_DIR, workspacePaths } from "./workspace.js";
import { summarizeCorpusScope, type CorpusScopeSummary } from "./corpusScope.js";
import {
  JobRecord,
  jobJsonPath,
  jobLogPath,
  listJobs,
  newJobId,
  readJobRecord,
  updateJobRecord,
  writeJobRecord
} from "./jobs/jobStore.js";
import { runGenerateJob } from "./jobs/runner.js";
import type { GenerateOptions } from "./types.js";
import { ORANGEPRO_VERSION } from "./version.js";
import { buildLabel, checkBuild } from "./buildInfo.js";
import { opActionsRun, renderActionsRun } from "./actionsRun.js";
import { opPublishTests, renderPublishTests } from "./publishTests.js";
import { InstallError, opInstallGithubAction, renderInstall } from "./actionsInstall.js";
import { loadRiskConfig } from "./score/riskConfig.js";
import { STATIC_ONLY_ENV } from "./staticOnly.js";
import { feedbackPrefsPath, feedbackUrl, invitationCooldownDays, readFeedbackPrefs, setInvitations } from "./feedback.js";

function out(line = ""): void {
  process.stdout.write(line + "\n");
}

function err(line: string): void {
  process.stderr.write(line + "\n");
}

function printScopePreflight(scope: CorpusScopeSummary): void {
  if (!scope.is_large) return;
  out("⚠ Large repository detected for OrangePro start.");
  out(
    `  ${scope.files.toLocaleString()} source/doc file(s)` +
      (scope.truncated ? " (scan truncated)" : "") +
      " — full deterministic analysis can still run, but AI/generation is clearer when scoped."
  );
  out("");
  out("Top-level breakdown:");
  for (const entry of scope.top_level.slice(0, 6)) {
    out(`  ${entry.files.toLocaleString().padStart(7)}  ${entry.path}  (${entry.note})`);
    if (entry.files >= scope.thresholds.large_scope_files && entry.children.length) {
      const children = entry.children
        .slice(0, 3)
        .map((child) => `${child.path} ${child.files.toLocaleString()}`)
        .join(", ");
      out(`           try deeper: ${children}`);
    }
  }
  out("");
  out("Suggested focused starts:");
  for (const entry of scope.suggested_scopes.slice(0, 4)) {
    out(`  - opro start ${entry.path} --generate-coverage`);
  }
  out("  - or run full local graph anyway: opro start . --generate-coverage --no-ai");
  out("");
}

function asBool(value: string | boolean | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  return value !== "false" && value !== "0";
}

function asList(value: string | boolean | undefined): string[] | undefined {
  if (typeof value !== "string") return undefined;
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}

function numericFlag(value: string | boolean | undefined): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** A limit where 0 means "none" (item 34). numericFlag reads 0 as "not given", which fell back to the default. */
function limitFlag(value: string | boolean | undefined): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

const HELP = `opro — OrangePro (local-first, BYOK, metadata-only artifacts)

Usage:
  opro                                       # one-command start: analyze, optional AI links + flows, report, RTM, agent handoff
  opro start [path] [--base <ref>] [--no-ai] [--no-ai-flows] [--generate-coverage] [--proof-limit 5] [--generate-limit 20] [--prompt-version v5] [--static-only] [--fresh] [--json]
    # writes .orangepro/behavior-coverage.html (detailed), short_behavior-coverage.html (summary) and tests.csv;
    # --static-only (or ORANGEPRO_STATIC_ONLY=1): draft tests but run nothing from the repository (no proof, no coverage run, no compile check)
    # when nothing changed since the last run, reuses its reports at once (--fresh runs in full anyway)
  opro roast [path] [--limit 5] [--json]     # keyless: find passing tests whose targeted mutant still survives
  opro init
  opro config model-use [allow|deny|ask]     # may OrangePro send code to your model provider? One answer for your user (~/.orangepro/config.json). A model on this machine needs no answer.
    # --use-model / --no-model on any command answer for that run; so does --provider or --model; ORANGEPRO_MODEL_USE=allow|deny for CI and MCP clients
  opro setup                                 # interactive: choose a default model provider + model (saved locally)
  opro analyze [path] [--paths a.csv,b.md] [--include-markdown true|false] [--generate-coverage] [--coverage-timeout-ms 120000] [--ai-flows] [--no-coverage-html] [--json]
    # writes an offline behavior-coverage view to .orangepro/behavior-coverage.html by default; --ai-flows also stages/applies AI candidate flows when a BYOK key is configured
  opro status [--json]
  opro coverage [path] [--generate] [--timeout-ms 120000] [--json]
    # detects runtime coverage artifacts (Go coverprofile, lcov, coverage.py XML, JaCoCo XML);
    # --generate runs local free coverage tooling where safely supported (Go, JS/TS scripts, pytest-cov XML, JaCoCo)
  opro doctor [--proof] [--json]   # --proof: why top targets are not Proven
  opro update [--force] [--json]
  opro changed --base <ref> [--json]
  opro changed-targets --base <sha> --merged <sha> [--range] [--limit 3] [--json]
    # read-only: maps the lines one merged change touched to exact functions (JavaScript, TypeScript, Python) and prints a target record for each selected one;
    # needs the graph, HEAD and a clean checkout at the merged commit; --range accepts a base that is not its first parent
  opro probe-fault --target-record <file> (--fault <operator>@<byte> | --fault-edit <file.json>) --oracle <file> --fixture <fixture-manifest.json> (--tests <file>[,<file>…] | --full-suite) --witness <file> [--full-suite] [--max-candidates <n>] [--accept-supplied-approvals] [--rationale <text>] [--allow-proposed-oracle] [--json]
    # one exact fault inside a bound target, run against the named existing tests on an original and a faulty copy,
    # every command inside the fixture's container (docker, network off); operators: rounding_floor_ceil, negation_removal;
    # the fixture names the test runner (mocha, vitest 4 or 5, jest 30), which must be installed in the checkout;
    # writes .orangepro/proof-runs/<run-id>/ and prints caught / missed / no claim
  opro test-brief --from-run <probe-fault run folder> [--add-to <test file>] [--source <checkout>] [--json]
    # for a fault the existing tests missed: writes brief.md and generation-request.json for a coding agent to write one test
  opro verify-test --from-run <probe-fault run folder> --brief <test-brief run folder> --candidate <patch> --assertion <assertion-record.json> [--source <checkout>] [--json]
    # the new test, as a patch that only adds one it(…) call (or test(…) on Vitest and Jest), on the original, the same fault, two text controls, restored,
    # and the whole suite, inside the container; the result field decides (the exit code is 0 for every result)
  opro draft-test --from-run <probe-fault run folder> --brief <test-brief run folder> [--provider anthropic|openai|ollama] [--model <id>] [--source <checkout>] [--json]
    # sends the brief's generation-request.json, and nothing else, to your model with your key (from this command's environment only;
    # name the provider when more than one key is set), writes candidate.patch and assertion-record.json from its one test, and runs
    # verify-test on them unchanged; at most 3 attempts per fault, each kept in its own run folder (default model: claude-opus-5-5)
  opro export-tests --from-run <verify-test run folder> [--source <checkout>] [--json]
    # from a verified_gap run: orangepro-tests.patch (test-only), diagnostic-fault.patch, a fresh replay inside the container
    # (the whole suite, with the patch, with the patch on the same fault, restored), verification-receipt.json (rows A-H) and summary.html
  opro system-probe --profile <system-profile.json> --repos <id>=<checkout>[,<id>=<checkout>…] --file <path> --function <name> (--fault <operator>@<byte> | --fault-edit <file.json>) [--tests <file>[,<file>…]] [--expected-behavior <text>] [--assisted] [--allow-pull] [--remove-leftovers] [--json]
    # one fault in one function of one service of a system made of several repositories: deploys the whole system (compose) inside one
    # outer container that runs its own Docker daemon, runs the system's own tests on the original twice and on the fault once, and
    # prints caught / ran but missed / not exercised / can't tell; the outer container mounts only the run folder (never the host's
    # Docker socket) and has no network while the system or its tests run; nothing is pulled without --allow-pull;
    # the function may be JavaScript, TypeScript or Python; a Python function takes --fault-edit (the built-in operators are JavaScript's);
    # writes .orangepro/system-runs/<run-id>/ (the result field decides; the exit code is 0 for every result)
  opro install-github-action [path] --profile-from <folder> [--base <branch>] [--opro-version <x.y.z> --build <sha256>] [--deliver draft-pr] [--dry-run | --yes] [--json]
  opro install-github-action [path] --uninstall [--yes] [--json]
    # preview by default (writes nothing): a post-merge workflow (.github/workflows/orangepro-proof.yml, contents: read, pinned actions)
    # and .orangepro/actions/ (the profile and its inputs); --yes writes them, never commits or pushes; a file you changed is a conflict, never overwritten
  opro actions-run --event-name push|workflow_dispatch --event <event.json> --profile <profile.json> --repo <checkout> --out <new folder> [--summary <file>] [--json]
    # the workflow's step: reads the event, stops when the change is not the profile's target, else installs inside the container and runs
    # changed-targets → probe-fault → test-brief → verify-test (the profile's test, replayed) → export-tests under one time limit;
    # writes result.json, summary.md and the run folders to --out; exit 0 for every result except an internal error
  opro publish-tests (--from-run <export-tests run folder> | --from-actions <actions-run output folder>) --repo <owner/name> --base <branch> [--merged <sha>] [--yes] [--out <folder>] [--summary <file>] [--json]
    # the trusted draft-PR publisher: runs no repository code and no git; checks the run (manifest, receipt, rows A-H, test-only patch, allowlist, build)
    # and that --base still points at the proven commit; with --yes, writes one commit on orangepro/tests/<sha12> and opens or finds one DRAFT PR
    # through the GitHub API (GITHUB_TOKEN or GH_TOKEN), reads it back and writes delivery-record.json; without --yes it writes nothing
  opro score [--json]
  opro gaps [--limit 10] [--min-priority medium] [--json]
    # also returns top_risk_gaps: unproven code symbols ranked by OrangePro Risk Score (P × I × D)
  opro record --target-symbol sym:file#Symbol [--test path] [--agent-pass true|false] [--evidence-ids id1,id2] [--provider openai] [--model gpt-5.3-codex] [--prompt-version v1] [--json]
    # record writes static reprove diagnostics only; public Proven requires \`opro prove\`
  opro prove --target-symbol sym:file#Symbol --test path (--replacement 'return ...;' | --fault-edit file.json [--member name]) [--target-file path] [--method name] [--replacement-mode return-json|promise-json] [--runner auto|vitest|jest|mocha|node:test|pytest] [--jest-config path] [--vitest-config path] [--test-env KEY=value] [--link-node-modules] [--target-record file.json] [--preview] [--json]
    # --fault-edit (JS/TS): one exact edit inside the function, in the format probe-fault takes; --preview prints the function's "location" for it
    # --member (JS/TS, with --fault-edit or --preview): a private method, getter or non-exported function of the same file as the place of the edit;
    #   recorded for the target only when the target reaches it in the file and the test ran the target
    # --link-node-modules: use the repository's installed packages in the proof's copies (needed when the copy cannot load its packages)
    # runs the dynamic targeted-proof oracle and writes a metadata-only ledger certificate only when baseline-green → mutant assertion-fail closes
    # --target-record: a changed-target record, rebuilt from the file, git and the graph and refused on any difference
    # --preview: for a JS/TS function (always changed by its exact position), print the diff only (no test run, no ledger record; --test not needed)
  opro prove-loop --target-symbol sym:file#Symbol --test path --replacement 'return ...;' [--setup 'npm run build'] [--setup 'npm ci'] [--setup-timeout-ms 120000] [--build 'npm run build'] [--build-timeout-ms 300000] [--source path] [--runner auto|vitest|jest|mocha|node:test|pytest] [--link-node-modules] [--target-record file.json] [--json]
    # trusted-local wrapper: runs each --setup command in the source checkout, then \`opro prove\` (unchanged oracle + cert), then refreshes the behavior report; setup failure returns unrunnable (never Proven)
    # --build (also on \`opro prove\`; or proof.build in .orangepro/config.json): plain words, run in each isolated copy after the fault and before the test,
    # for tests that import built files (TS/JS); a build that fails or runs past its limit is unrunnable, with the reason
  opro recipe db-sqljs --target-symbol sym:file#Class.method --entity file#Entity --out orangepro_generated/<name>.sqljs.spec.ts [--source path] [--seed-field name] [--json]
    # writes a REAL NestJS+TypeORM sqljs integration spec (in-memory) + setup profile; makes a DB-backed baseline runnable so \`opro prove-loop\` can close Proven. Never mocks the target.
  opro stats [--json]
  opro rtm [--format md|csv|json] [--base <ref>] [--out <path>] [--status proven,no-link] [--limit N] [--json]
    # Markdown is capped by default for large repos; use --format json/csv for full machine-readable RTM
  opro ai-links [--all] [--apply] [--provider openai|anthropic|ollama] [--model <name>] [--max-behaviors <n>] [--symbols-per-behavior <n>] [--max-prompt-tokens <n>] [--json]
    # opt-in AI lane: stage weak candidate behavior↔code links in .orangepro/ai/links.json; --apply merges them into candidate_edges only
  opro ai-flows [--apply] [--provider openai|anthropic|ollama] [--model <name>] [--json]
    # opt-in AI lane: stage candidate behavior flows (closed anchor set) in .orangepro/flows.json; --apply stores them under analysis.candidate_flows only — a verify-these worklist, never evidence
  opro generate [--target REQ-001] [--base <ref>] [--pr <n> [--yes]] [--changed] [--framework playwright] [--limit 3] [--prompt-version v2|v5] [--provider openai|anthropic|ollama|deterministic] [--model <name>] [--compare] [--raw] [--background] [--json]
    # default: one graph-grounded suite, saved to the local graph (--raw: prompt-only instead). --compare: also makes a prompt-only suite and has a judge score both (about three times the model use), and writes a fresh report
    # --base <ref>: NON-MUTATING default for PR/branch review — generate only for the behaviors the diff vs <ref> touches (e.g. --base main); read-only \`git diff\`, no checkout
    # --pr <n>:     MUTATING escape hatch — checks out PR #n (switches your working tree) via the GitHub CLI \`gh\`, re-analyzes, targets its diff; needs confirmation (--yes/--force or a y/N prompt) and refuses on a dirty tree
    # --changed:    target the current branch's diff vs its base (main/master), code changes only (docs ignored)
    # --background: run the job detached (one suite → result file of run hints; with --compare, the comparison), return a job id immediately; poll with \`opro jobs <id>\`
  opro jobs [<job-id>] [--json]                # list background jobs, or show one (status + outputs + log tail)
  opro explain <generated_test_id> [--json]
  opro agent [--client generic|claude-code|cursor|codex|opencode|windsurf] [--json]
    # prints MCP config + copy-paste instructions for a coding agent to write/run grounded tests
  opro export [--out orangepro-evidence-pack.json] [--include-generated-bodies] [--graph-html] [--json]
  opro export --format graph-html [--out orangepro-graph.html]   # offline evidence-graph explorer only
  opro mcp
  opro feedback [on|off|status]   # prints the feedback link; off/on hides/shows the "Did this help?" invitation in reports

The command is also available as \`orangepro-local\`. If \`opro\` is not on your PATH,
run \`npm link\` once after \`npm run build\`, or invoke it directly with
\`node dist/local/cli.js <command>\`.

Default exports and graph HTML are metadata-only. Generated test bodies stay local
unless explicitly exported (--include-generated-bodies); source is read in-process
for generation but never stored or uploaded. OrangePro sends no usage data; feedback
is a link you choose to open, and the form sends nothing until you press Submit. Test generation uses your own model key
(BYOK). Use a strong current model for real evaluation; cheaper models are fine for
smoke tests but hallucinate more. With no key, generate returns setup guidance and no
tests — the offline deterministic stand-in is opt-in only (--provider deterministic or
ORANGEPRO_ALLOW_DETERMINISTIC=1).
`;

const DEFAULT_MARKDOWN_RTM_LIMIT = 500;

function printJson(value: unknown): void {
  out(JSON.stringify(value, null, 2));
}

/**
 * --target-record <file.json>: a changed-target record, for `prove` and `prove-loop`.
 * The operation rebuilds it from the file, git and the graph before using it; here it
 * may only name the symbol when --target-symbol is left out.
 */
function readTargetRecordFlag(cwd: string, flag: string | boolean | undefined): TargetRecord | undefined {
  if (flag === undefined) return undefined;
  if (typeof flag !== "string") throw new Error("--target-record requires a path to a record file (JSON)");
  try {
    return JSON.parse(readFileSync(resolve(cwd, flag), "utf8")) as TargetRecord;
  } catch (e) {
    throw new Error(`--target-record ${flag} could not be read as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function installCliProgress(label: string): () => void {
  let step = 0;
  let lastPct: number | null = null;
  setProgressReporter((message, progress) => {
    step++;
    if (progress && progress.total > 0) {
      lastPct = Math.max(0, Math.min(100, Math.round((progress.current / progress.total) * 100)));
    }
    const meter = lastPct === null ? "" : ` [${bar(lastPct / 100)}] ${lastPct}% (${100 - lastPct}% left)`;
    err(`[opro ${label} ${String(step).padStart(2, "0")}]${meter} ${message}`);
  });
  return () => setProgressReporter(null);
}

/** Commands that can send code to a model provider. */
const MODEL_COMMANDS = new Set(["start", "roast", "generate", "draft-test", "ai-links", "ai-flows", "prove-loop"]);

function bar(value: number): string {
  const filled = Math.round(value * 10);
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

/** `--deliver draft-pr` is the only delivery the installer adds (V3). */
function deliverFlag(value: unknown): "draft-pr" {
  if (value !== "draft-pr") throw new Error("--deliver takes draft-pr (the opt-in job that opens a draft test PR)");
  return "draft-pr";
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version")) {
    out(ORANGEPRO_VERSION);
    return 0;
  }
  const [rawCommand, ...rawRest] = argv;
  const command = !rawCommand || rawCommand.startsWith("--") ? "start" : rawCommand;
  const rest = !rawCommand || rawCommand.startsWith("--") ? argv : rawRest;
  const { positionals, flags } = parseArgs(rest);
  const json = asBool(flags.json, false);
  const cwd = process.cwd();
  // --static-only: read and draft, never run the repository's code. The variable carries it to every check and child.
  if (asBool(flags["static-only"], false)) process.env[STATIC_ONLY_ENV] = "1";
  // Model use is opt-in. This command's own answer: --no-model, --use-model, or a provider or model named on it.
  const namedProvider = typeof flags.provider === "string" && flags.provider !== "deterministic";
  const commandModelUse = asBool(flags["no-model"], false)
    ? "deny"
    : asBool(flags["use-model"], false) || namedProvider || typeof flags.model === "string"
      ? "allow"
      : undefined;
  if (commandModelUse) process.env[MODEL_USE_ENV] = commandModelUse;

  if (command === "help" || flags.help || flags.version) {
    if (flags.version) {
      out(ORANGEPRO_VERSION);
      return 0;
    }
    out(HELP);
    return 0;
  }

  // P0.6: run only the build the stamp names; a build changed or mixed after it was made is refused.
  const build = checkBuild();
  if (build.status === "stale") {
    err(`OrangePro refused to run: this build is stale or mixed, because ${build.reason}. Reinstall the package, or rebuild it with npm run build.`);
    return 2;
  }

  // Preload configured tree-sitter grammars before analysis so the sync analyzer
  // can extract via AST. Idempotent; only the analysis commands pay for it.
  if (command === "start" || command === "roast" || command === "analyze" || command === "update" || command === "generate" || command === "record" || command === "prove" || command === "prove-loop" || command === "actions-run") {
    await preloadTreeSitter(treeSitterLanguages());
  }
  // Ask once, in a terminal, before a command that can send code to a model provider; the answer is kept for the user.
  if (MODEL_COMMANDS.has(command) && !json && !asBool(flags["no-ai"], false) && Boolean(process.stdin.isTTY) && needsModelUseQuestion(process.env, { provider: typeof flags.provider === "string" ? flags.provider : undefined })) {
    out(MODEL_USE_QUESTION_SCOPE);
    const yes = await confirmTTY(MODEL_USE_QUESTION);
    rememberModelUse(yes ? "allow" : "deny");
    out(yes ? "Model use is on; saved for your user (opro config model-use deny turns it off)." : MODEL_USE_OFF_LINE);
  }
  // changed-targets reads Python files with the same grammar the analyzer used.
  if (command === "changed-targets") await preloadTreeSitter(["python"]);
  // A Python target of system-probe is read with the same grammar; a JavaScript target needs none.
  if (command === "system-probe" && /\.py$/i.test(String(flags.file ?? ""))) await preloadTreeSitter(["python"]);

  switch (command) {
    case "config": {
      const [key, value] = positionals;
      if (key !== "model-use") throw new Error("opro config takes: model-use [allow|deny|ask]");
      if (value === undefined) {
        const remembered = rememberedModelUse();
        out(remembered ? `model-use: ${remembered} (saved for your user)` : "model-use: ask (no answer saved; a run in a terminal asks once)");
        return 0;
      }
      const answer = parseModelUseAnswer(value);
      if (!answer && value !== "ask") throw new Error("opro config model-use takes allow, deny or ask");
      rememberModelUse(answer);
      out(answer ? `model-use: ${answer} (saved for your user)` : "model-use: ask (answer forgotten; the next run in a terminal asks)");
      return 0;
    }
    case "start": {
      const source = positionals[0] || ".";
      if (!json) printScopePreflight(summarizeCorpusScope(resolve(source)));
      const clearProgress = !json ? installCliProgress("start") : () => undefined;
      let res;
      try {
        res = await opStart(cwd, {
          source,
          baseRef: typeof flags.base === "string" ? flags.base : undefined,
          includeMarkdown: asBool(flags["include-markdown"], true),
          generateCoverage: asBool(flags["generate-coverage"], false),
          coverageTimeoutMs: numericFlag(flags["coverage-timeout-ms"]),
          ai: !asBool(flags["no-ai"], false),
          aiAll: asBool(flags["ai-all"], false),
          aiFlows: !asBool(flags["no-ai-flows"], false),
          autoLimit: numericFlag(flags["auto-limit"]),
          proofLimit: limitFlag(flags["proof-limit"]),
          generateLimit: limitFlag(flags["generate-limit"]),
          noAuto: asBool(flags["no-auto"], false),
          promptVersion: flags["prompt-version"] === "v5" ? "v5" : undefined,
          provider: typeof flags.provider === "string" ? flags.provider : undefined,
          model: typeof flags.model === "string" ? flags.model : undefined,
          fresh: asBool(flags.fresh, false)
        });
      } finally {
        clearProgress();
      }
      if (json) printJson(res);
      else if (res.reuse?.status === "reused") {
        out("OrangePro start: nothing changed since the last run.");
        out(`  build:          ${buildLabel()}`);
        out(`  ${res.next_actions[0] ?? ""}`);
        if (res.behavior_coverage_path) {
          out(`  detailed report: ${res.behavior_coverage_path}`);
          if (existsSync(shortReportPath(res.behavior_coverage_path))) out(`  short summary:   ${shortReportPath(res.behavior_coverage_path)}`);
        }
        out("  To analyse again anyway: opro start --fresh");
      } else {
        out("OrangePro start complete.");
        const ranking = loadRiskConfig(resolve(source));
        const excluded = ranking.config.classification.rank_exclude_paths;
        out(`  build:          ${buildLabel()}`);
        out(`  ranking config: ${ranking.hash}; rank-exclude paths: ${excluded.length > 0 ? excluded.join(", ") : "none"}`);
        out(`  graph:          ${res.analyze.graph_path}`);
        if (res.behavior_coverage_path) {
          out(`  behavior coverage: ${res.behavior_coverage_path}`);
          out(`    open with:    open ${res.behavior_coverage_path}`);
          if (existsSync(shortReportPath(res.behavior_coverage_path))) out(`  short summary:     ${shortReportPath(res.behavior_coverage_path)}`);
        }
        if (res.coverage_report_path) out(`  coverage report: ${res.coverage_report_path}`);
        if (res.generation_diagnostics_path) out(`  generation diagnostics: ${res.generation_diagnostics_path}`);
        if (modelUsageLine(res.model_usage)) out(`  ${modelUsageLine(res.model_usage)}`);
        out(`  RTM:            ${res.rtm.rtm_path}${res.rtm.rows.length < res.rtm.summary.total ? ` (capped ${res.rtm.rows.length}/${res.rtm.summary.total} rows)` : ""}`);
        out(`  Proven:                ${res.rtm.summary.proven}/${res.rtm.summary.total} (static map covers all ${res.rtm.summary.total}; dynamic proof verifies the top ${res.auto_prove.attempted || "few"})`);
        if (res.rtm.summary.total > 0 && res.rtm.summary.proven === 0) {
          out("  Proof next:            no behavior is proven yet; run from a coding agent with a model key and follow the generated-test proof handoff.");
        }
        const ap = res.auto_prove;
        const gen = res.generation;
        out(`  Test generation:       ${gen.status} — ${gen.runnable}/${gen.generated} runnable, ${Math.max(0, gen.drafts - gen.runnable)} blocked draft(s)`);
        if (gen.reason) out(`    generation reason:   ${gen.reason}`);
        if (ap.status === "skipped-no-key") {
          out(`  Dynamic proof:         skipped — ${ap.reason ?? "no provider key"}`);
        } else if (ap.status === "disabled") {
          out("  Dynamic proof:         not attempted (--no-auto)");
        } else if (ap.ran) {
          out(`  Dynamic proof:         attempted top ${ap.attempted} target(s), ${ap.proven} proven`);
          if (ap.proven === 0) {
            const dom = dominantBlockReason(ap.needs_setup);
            if (dom) out(`    blocked because:     ${dom.label} (${dom.count}/${dom.total}); static links still shown`);
          }
          for (const file of ap.generated_files) out(`    wrote:               ${file}`);
          for (const attempt of ap.needs_setup) out(`    needs setup:         ${attempt.target_symbol} — ${attempt.reason ?? "baseline/setup did not run"}`);
          for (const skip of ap.skipped) out(`    skipped:             ${skip.target_symbol ?? skip.title} — ${skip.reason}`);
        }
        out(`  Runs under tests:      ${res.rtm.summary.runtime_covered}`);
        // G6: same-denominator coverage-vs-proof reveal — renders only when runtime
        // coverage was ingested; percentages share summary.total (never mixed scopes).
        const reveal = coverageRevealLine(res.rtm.summary);
        if (reveal) out(`  ${reveal}`);
        out(`  Linked:                ${res.rtm.summary.associated} (static test link, not dynamic proof)`);
        out(`  No linked test:         ${res.rtm.summary.no_link}`);
        out(`  AI-linked:      ${res.ai_linked.behaviors} behavior(s), ${res.ai_linked.symbols} symbol(s), ${res.ai_linked.links} weak link(s) — not coverage`);
        if (res.ai_links.status === "applied") {
          const generated = res.ai_links.generate?.mode === "generate" ? res.ai_links.generate : undefined;
          const applied = res.ai_links.apply?.mode === "apply" ? res.ai_links.apply : undefined;
          out(`  AI grounding:   applied ${applied?.applied_links ?? 0} weak link(s)${generated?.cache_hit ? " (cache hit)" : ""}`);
        } else {
          out(`  AI grounding:   ${res.ai_links.status}${res.ai_links.reason ? ` — ${res.ai_links.reason}` : ""}`);
        }
        if (res.ai_flows.status === "applied") {
          const generated = res.ai_flows.generate?.mode === "generate" ? res.ai_flows.generate : undefined;
          const applied = res.ai_flows.apply?.mode === "apply" ? res.ai_flows.apply : undefined;
          out(`  AI flows:       applied ${applied?.applied_flows ?? 0} candidate flow(s)${generated?.cache_hit ? " (cache hit)" : ""} — not evidence`);
        } else {
          out(`  AI flows:       ${res.ai_flows.status}${res.ai_flows.reason ? ` — ${res.ai_flows.reason}` : ""}`);
        }
        if (res.changed.status === "ok") {
          out(`  PR scope:       ${res.changed.changed_files.length} changed file(s) vs ${res.changed.base_ref}`);
          out(`  affected:       ${res.changed.affected_behaviors.length} behavior(s), ${res.changed.affected_tests.length} test(s)`);
        } else {
          out(`  PR scope:       ${res.changed.status} vs ${res.changed.base_ref}`);
        }
        out("");
        out("Next actions for your coding agent:");
        for (const action of res.next_actions) out(`  - ${action}`);
        out("");
        out("Install/use MCP in an agent:");
        out("  - opro agent --client codex");
        out("  - opro agent --client claude-code");
        out("  - opro agent --client cursor");
        out("  - opro agent --client opencode");
        // opStart aggregates warnings from ai-flows generate AND apply — the same
        // message (e.g. the prompt entry cap) can legitimately arrive twice.
        // Dedupe at print time; JSON output keeps the raw array.
        for (const w of [...new Set(res.warnings)]) out(`  warning: ${w}`);
      }
      return 0;
    }

    case "roast": {
      const source = positionals[0] || ".";
      const limit = numericFlag(flags.limit) ?? numericFlag(flags["auto-limit"]) ?? 5;
      const clearProgress = !json ? installCliProgress("roast") : () => undefined;
      let res;
      try {
        opAnalyze(cwd, { source });
        res = await autoProve(
          cwd,
          { autoLimit: limit, existingOnly: true },
          { clock: () => new Date().toISOString(), env: process.env, proveLoop: opProveLoop }
        );
      } finally {
        clearProgress();
      }
      // A survivor is a test that RAN the function and still passed. A test that never ran it, or
      // one where that could not be checked, is listed apart and is never called a survivor.
      const survived = res.attempts.filter(isRoastSurvivor);
      const notExercised = res.attempts.filter(isNotExercised);
      const reachUnknown = res.attempts.filter(isReachUnknown);
      // A test that fails on the original code: nothing was measured, and it is never a survivor.
      const failedOriginal = res.attempts.filter((a) => a.classification === "non_killing" && failedOnOriginal(a.mutant_status));
      const otherOutcomes = res.attempts.filter(
        (a) => a.classification !== "proven" && a.classification !== "needs_setup" && !isRoastSurvivor(a) && !isNotExercised(a) && !isReachUnknown(a) && !failedOriginal.includes(a)
      );
      const brief = (a: (typeof res.attempts)[number]) => ({
        target_symbol: a.target_symbol,
        test_path: a.test_path,
        mutant_status: a.mutant_status,
        reason: a.reason
      });
      const payload = {
        status: "roast",
        source,
        attempted: res.attempted,
        dynamically_proven: res.proven,
        survived_mutants: survived.length,
        needs_setup: res.needs_setup,
        survivors: survived.map(brief),
        not_exercised: notExercised.map(brief),
        reach_unknown: reachUnknown.map(brief),
        failed_on_original: failedOriginal.map(brief),
        other_outcomes: otherOutcomes.map(brief)
      };
      if (json) {
        printJson(payload);
      } else {
        out("OrangePro roast complete.");
        out(`  attempted:            ${payload.attempted}`);
        out(`  Newly proven this run: ${payload.dynamically_proven}`);
        out(`  Survived mutants:     ${payload.survived_mutants}`);
        if (notExercised.length > 0) out(`  Not exercised:        ${notExercised.length}`);
        if (reachUnknown.length > 0) out(`  Reach unknown:        ${reachUnknown.length}`);
        if (failedOriginal.length > 0) out(`  Fails on original:    ${failedOriginal.length}`);
        if (res.needs_setup.length > 0) out(`  Could not run:        ${res.needs_setup.length}`);
        if (otherOutcomes.length > 0) out(`  Other outcomes:       ${otherOutcomes.length} (opro doctor --proof names each)`);
        if (survived.length > 0) {
          out("");
          out(`${survived.length} passing test(s) ran the target and still passed when OrangePro replaced it with a sentinel mutant:`);
          for (const attempt of survived.slice(0, limit)) {
            out(`  - ${attempt.test_path} survived mutant on ${attempt.target_symbol}`);
            if (attempt.reason) out(`    reason: ${attempt.reason}`);
          }
          out("");
          out("Equivalent mutants can also survive, so treat this as a proof-strengthening queue, not automatic blame.");
          out("Survived mutants are not Proven. They are targets for stronger assertions.");
        } else if (res.proven > 0) {
          out("  verdict:              no survived targeted mutants found in this pass.");
        } else if (res.needs_setup.length > 0) {
          const dom = dominantBlockReason(res.needs_setup);
          out(`  verdict:              proof could not run for ${res.needs_setup.length} target(s)${dom ? `; dominant blocker: ${dom.label}` : ""}.`);
        } else {
          out("  verdict:              no survived targeted mutants found in this pass.");
        }
        if (notExercised.length > 0) {
          out("");
          out(`${notExercised.length} linked test(s) never run the target, so they could not catch a break in it:`);
          for (const attempt of notExercised.slice(0, limit)) {
            out(`  - ${attempt.test_path} never runs ${attempt.target_symbol}`);
          }
          out("These are not survivors: link or write a test that calls the function.");
        }
        if (reachUnknown.length > 0) {
          out("");
          out(`${reachUnknown.length} test(s) passed on the mutant, but whether they run the target could not be checked:`);
          for (const attempt of reachUnknown.slice(0, limit)) {
            out(`  - ${attempt.test_path} on ${attempt.target_symbol}`);
          }
          out("Reach unknown is not a finding about the test.");
        }
        if (failedOriginal.length > 0) {
          out("");
          out(`${failedOriginal.length} test(s) fail on the original code, so no break was tried and nothing was measured:`);
          for (const attempt of failedOriginal.slice(0, limit)) {
            out(`  - ${attempt.test_path} on ${attempt.target_symbol}`);
          }
          out("These are not survivors: fix or skip the failing test, then re-run.");
        }
      }
      return 0;
    }

    case "init": {
      const res = opInit(cwd);
      if (json) printJson(res);
      else {
        out("Initialized OrangePro local workspace.");
        out(`  graph:  ${res.graph_path}`);
        out(`  config: ${res.config_path}`);
        out("Next: opro analyze .");
      }
      return 0;
    }

    case "setup": {
      if (json) {
        err("`opro setup` is interactive and cannot be combined with --json. Pass --provider/--model to `generate` instead.");
        return 2;
      }
      if (!process.stdin.isTTY) {
        err("`opro setup` is interactive — run it in a terminal, or pass --provider/--model to `opro generate`.");
        return 2;
      }
      const sel = await pickProviderInteractively();
      if (!sel) {
        out("Setup cancelled — no changes made.");
        return 0;
      }
      if (sel.provider === "deterministic" || !sel.model) {
        out("Deterministic is the offline stand-in — nothing to save.");
        out("Use it per run: opro generate --provider deterministic");
        return 0;
      }
      opSetModelDefault(cwd, { provider: sel.provider, model: sel.model });
      out(`Saved default: ${sel.provider} / ${sel.model}  →  .orangepro/config.json`);
      out("API keys still come from your environment (never saved). Override any run with --provider/--model.");
      out("Next: opro analyze . && opro generate");
      return 0;
    }

    case "analyze": {
      const path = positionals[0] || ".";
      const clearProgress = !json ? installCliProgress("analyze") : () => undefined;
      try {
        const res = opAnalyze(cwd, {
          source: path,
          paths: asList(flags.paths),
          includeMarkdown: asBool(flags["include-markdown"], true),
          generateCoverage: asBool(flags["generate-coverage"], false),
          coverageTimeoutMs: numericFlag(flags["coverage-timeout-ms"])
        });
        let aiFlows:
          | { status: "applied"; generate: Awaited<ReturnType<typeof opAiFlows>>; apply: Awaited<ReturnType<typeof opAiFlows>> }
          | { status: "skipped"; reason: string }
          | undefined;
        const aiFlowWarnings: string[] = [];
        if (asBool(flags["ai-flows"], false)) {
          try {
            reportProgress("analyze: generating AI candidate flows");
            const generated = await opAiFlows(cwd, {
              provider: typeof flags.provider === "string" ? flags.provider : undefined,
              model: typeof flags.model === "string" ? flags.model : undefined
            });
            reportProgress("analyze: applying AI candidate flows");
            const applied = await opAiFlows(cwd, { apply: true });
            aiFlows = { status: "applied", generate: generated, apply: applied };
            aiFlowWarnings.push(...generated.warnings, ...applied.warnings);
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            aiFlows = { status: "skipped", reason };
            aiFlowWarnings.push(`AI candidate flows skipped: ${reason}`);
          }
        }
        const htmlWarnings: string[] = [];
        // The offline behavior-coverage view is the single HTML written by analyze
        // (opt out with --no-coverage-html). A render failure must NEVER fail analyze.
        let coverageHtml: string | undefined;
        if (!asBool(flags["no-coverage-html"], false)) {
          try {
            reportProgress("analyze: writing behavior coverage HTML");
            coverageHtml = opBehaviorCoverageHtml(cwd, `${WORKSPACE_DIR}/behavior-coverage.html`).behavior_coverage_path;
          } catch (e) {
            htmlWarnings.push(`behavior coverage view not written: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        // COVERAGE_REPORT.md (3-file contract) — written by default; a render
        // failure must NEVER fail analyze (the graph is already saved).
        let coverageReport: string | undefined;
        try {
          reportProgress("analyze: writing coverage report");
          coverageReport = opCoverageReport(cwd, `${WORKSPACE_DIR}/COVERAGE_REPORT.md`).coverage_report_path;
        } catch (e) {
          htmlWarnings.push(`coverage report not written: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (json) printJson({ ...res, warnings: [...res.warnings, ...aiFlowWarnings], ...(aiFlows ? { ai_flows: aiFlows } : {}), behavior_coverage_path: coverageHtml, coverage_report_path: coverageReport });
        else {
          out(`Analyzed ${path}`);
          out(`  sources:                 ${res.sources_count}`);
          out(`  entities:                ${res.entities_count}`);
          out(`  relationships:           ${res.relationships_count}`);
          out(`  candidate relationships: ${res.candidate_relationships_count}`);
          out(`  AI-linked:               ${res.ai_linked.behaviors} behavior(s), ${res.ai_linked.symbols} symbol(s), ${res.ai_linked.links} weak link(s) — not coverage`);
          if (aiFlows?.status === "applied") {
            const generated = aiFlows.generate.mode === "generate" ? aiFlows.generate : undefined;
            const applied = aiFlows.apply.mode === "apply" ? aiFlows.apply : undefined;
            out(`  AI flows:                ${applied?.applied_flows ?? 0} candidate flow(s)${generated?.cache_hit ? " (cache hit)" : ""} — not evidence`);
          } else if (aiFlows) {
            out(`  AI flows:                ${aiFlows.status}${aiFlows.reason ? ` — ${aiFlows.reason}` : ""}`);
          }
          out(`  behavior anchors:        ${res.behavior_anchors_count}`);
          out(`  files scanned:           ${res.analysis.files_scanned ?? "?"}`);
          if (res.analysis.not_supported) {
            const ns = res.analysis.not_supported;
            const byCode = Object.entries(ns.by_code).map(([code, count]) => `${count} ${code}`).join(", ");
            out(`  not supported (JS/TS):   ${ns.total} export shape(s) seen but not mapped — ${byCode}`);
          }
          if (res.analysis.runtime_coverage) {
            const rc = res.analysis.runtime_coverage;
            out(`  runtime covered:         ${rc.covered_symbols}/${rc.total_eligible_symbols} (${rc.covered_pct}%)`);
            out(`  runtime artifacts:       ${rc.artifacts.map((a) => a.path).join(", ") || "none"}`);
          } else if (asBool(flags["generate-coverage"], false)) {
            out("  runtime covered:         not available (coverage generation did not produce an ingestible report)");
          }
          out(`  graph:                   ${res.graph_path}`);
          if (coverageHtml) {
            out(`  behavior coverage:       ${coverageHtml}`);
            out(`    open with: open ${coverageHtml}`);
            if (existsSync(shortReportPath(coverageHtml))) out(`  short summary:           ${shortReportPath(coverageHtml)}`);
          }
          if (coverageReport) out(`  coverage report:         ${coverageReport}`);
          for (const w of [...new Set([...res.warnings, ...aiFlowWarnings, ...htmlWarnings])]) out(`  warning: ${w}`);
          const sugg = res.analysis.exclude_suggestions ?? [];
          if (sugg.length) {
            out("");
            out("Speed up / de-noise — directories with no code/test/config/doc evidence (add to .orangeproignore):");
            for (const s of sugg.slice(0, 8)) out(`  ${s.path}/   (${s.files} files)`);
          }
          if (res.behavior_anchors_count === 0) {
            // Catch the dead-end here, not three commands later at `generate`.
            out("");
            out("⚠ Not test-ready: 0 behavior anchors found — gaps/generate have nothing to target yet.");
            printNoAnchorsHelp();
            out("(score, doctor, and export still work on the current graph.)");
          } else {
            out("Next: opro score | doctor | gaps | generate");
          }
        }
        return 0;
      } finally {
        clearProgress();
      }
    }

    case "coverage": {
      const path = positionals[0] || ".";
      const clearProgress = !json ? installCliProgress("coverage") : () => undefined;
      let res;
      try {
        res = opRuntimeCoverage(cwd, {
          source: path,
          generate: asBool(flags.generate, false),
          timeoutMs: numericFlag(flags["timeout-ms"])
        });
      } finally {
        clearProgress();
      }
      if (json) printJson(res);
      else {
        out(`Coverage artifacts for ${path}`);
        if (res.artifacts.length) {
          out("  found:");
          for (const a of res.artifacts) {
            out(`    ${a.path} (${a.language}, ${a.format}, suite=${a.suite} [${a.suite_source}]${a.ingestible ? ", ingestible now" : ", detected only"})`);
            if (a.command) out(`      command: ${a.command}`);
          }
        } else {
          out("  found: none");
        }
        if (res.generated.length) {
          out("  generated:");
          for (const g of res.generated) {
            out(`    ${g.ok ? "ok" : "failed"} ${g.module_dir}: ${g.command}`);
            if (g.artifact_path) out(`      artifact: ${g.artifact_path}`);
            if (g.reason) out(`      reason: ${g.reason}`);
          }
        }
        if (res.suggested_commands.length) {
          out("  suggested local coverage commands:");
          for (const s of res.suggested_commands.slice(0, 8)) {
            out(`    (${s.language}) cd ${s.cwd} && ${s.command}`);
            out(`      ${s.reason}`);
          }
        }
        for (const w of res.warnings) out(`  warning: ${w}`);
        out("");
        out("Next: run `opro analyze .` to ingest detected artifacts, or `opro analyze . --generate-coverage` to generate and ingest in one step.");
      }
      return 0;
    }

    case "status": {
      const res = opStatus(cwd);
      if (json) printJson(res);
      else {
        out(`Workspace:   ${res.workspace_initialized ? "initialized" : "not initialized"}`);
        out(`Freshness:   ${res.freshness}${res.changed_files ? ` (${res.changed_files} changed files)` : ""}`);
        out(`Score:       ${res.quality_score ?? "n/a"}`);
        out(`Can generate: ${res.can_generate_tests}`);
        out(`Sources:     ${Object.entries(res.sources).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
        out(`Privacy:     local-only, upload=${res.privacy.upload_enabled}, snippets_in_pack=${res.privacy.source_snippets_in_pack}`);
        if (res.analysis) {
          const a = res.analysis;
          out(
            `Coverage:    ${a.inferred_flows} behavior anchors / ${a.test_files} test files` +
              (a.flows_truncated ? `  ⚠ ${a.flows_truncated} truncated (raise ORANGEPRO_MAX_FLOWS)` : "")
          );
        }
        if (res.freshness === "stale") out("Run: opro update");
      }
      return 0;
    }

    case "doctor": {
      if (asBool(flags.proof, false)) {
        const res = opProofDoctor(cwd);
        if (json) printJson(res);
        else {
          out(res.headline);
          for (const b of res.blockers) {
            out(`  ${b.count} target${b.count === 1 ? "" : "s"} blocked by ${b.label}${b.source === "preflight" ? " (preflight — no test was run)" : ""}`);
            out(`     e.g. ${b.representative.target_symbol}${b.representative.reason ? ` — ${b.representative.reason}` : ""}`);
            out(`     next: ${b.next_step}`);
          }
          for (const nk of res.non_killing) {
            out(`  ${nk.label}: ${nk.target_symbol}${nk.test_path ? ` (test: ${nk.test_path})` : ""}`);
            out(`     ${nk.note}`);
          }
        }
        return 0;
      }
      const res = opDoctor(cwd);
      if (json) printJson(res);
      else {
        out(`Status: ${res.status}`);
        out("Recommendations (smallest next steps to improve generated tests):");
        for (const r of res.recommendations) out(`  ${r.priority}. ${r.action}  [${r.expected_score_impact}]\n     why: ${r.why}`);
        out(`Can continue without these: ${res.can_continue_without_recommendations}`);
        out(addonStatusLine(await addonStatusFor(cwd)));
      }
      return 0;
    }

    case "update": {
      const clearProgress = !json ? installCliProgress("update") : () => undefined;
      let res;
      try {
        res = opUpdate(cwd, { force_full_rebuild: asBool(flags.force, false) });
      } finally {
        clearProgress();
      }
      if (json) printJson(res);
      else {
        out(`Update: ${res.status}`);
        out(`  changed files:        ${res.changed_files}`);
        out(`  updated entities:     ${res.updated_entities}`);
        out(`  stale generated tests: ${res.stale_generated_tests}`);
        for (const w of res.warnings) out(`  warning: ${w}`);
      }
      return 0;
    }

    case "changed": {
      const res = opChanged(cwd, typeof flags.base === "string" ? flags.base : undefined);
      if (json) printJson(res);
      else if (res.status !== "ok") {
        out(`No diff analysis (${res.status}) vs ${res.base_ref}.`);
        if (res.guidance) out(res.guidance);
      } else {
        out(`Changed vs ${res.base_ref}: ${res.changed_files.length} files`);
        for (const f of res.changed_files.slice(0, 20)) out(`  - ${f}`);
        const ab = res.affected_behaviors;
        out(`Affected behaviors: ${ab.length}${ab.length ? ` — ${ab.slice(0, 10).join(", ")}${ab.length > 10 ? ` … (+${ab.length - 10} more; use --json)` : ""}` : ""}`);
        out(`Affected tests:     ${res.affected_tests.join(", ") || "none"}`);
        out("Recommended actions:");
        for (const a of res.recommended_actions) out(`  - ${a}`);
      }
      return 0;
    }

    case "changed-targets": {
      const res = opChangedTargets(cwd, {
        base: typeof flags.base === "string" ? flags.base : undefined,
        merged: typeof flags.merged === "string" ? flags.merged : undefined,
        range: asBool(flags.range, false),
        limit: numericFlag(flags.limit)
      });
      if (json) printJson(res);
      else for (const line of renderChangedTargets(res)) out(line);
      // A refusal is not a result: scripts must not read it as "no targets".
      return res.status === "refused" ? 1 : 0;
    }

    case "probe-fault": {
      const need = (flag: string): string => {
        const value = flags[flag];
        if (typeof value !== "string" || value.trim() === "") throw new Error(`probe-fault requires --${flag}`);
        return value;
      };
      const readJson = (flag: string): unknown => {
        try {
          return JSON.parse(readFileSync(resolve(cwd, need(flag)), "utf8"));
        } catch (e) {
          throw new Error(`--${flag} ${String(flags[flag])} could not be read as JSON: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      let res;
      try {
        // Add-on: with no --fault or no --oracle, an installed add-on may propose one. Without an add-on nothing here changes.
        const targetRecord = readTargetRecordFlag(cwd, need("target-record"));
        const given = (flag: string): boolean => typeof flags[flag] === "string" && (flags[flag] as string).trim() !== "";
        const addonSource = sourceRootFor(cwd, typeof flags.source === "string" ? flags.source : undefined);
        if (given("fault") && given("fault-edit")) throw new Error("probe-fault takes --fault or --fault-edit, not both");
        const personFault = given("fault") || given("fault-edit");
        let personEdit: FaultEditInput | undefined;
        if (given("fault-edit")) {
          const checked = checkFaultEditInput(readJson("fault-edit"));
          if (!checked.ok) throw new ProbeFaultRefusal("invalid_fault_spec", checked.message);
          personEdit = checked.input;
        }
        let cap: number | null = null;
        if (flags["max-candidates"] !== undefined) {
          const n = Number(flags["max-candidates"]);
          if (!Number.isInteger(n) || n < 1 || n > MAX_CANDIDATES) throw new Error(`--max-candidates must be a whole number from 1 to ${MAX_CANDIDATES}`);
          if (personFault) throw new Error("--max-candidates applies only when an add-on proposes the faults; leave out --fault and --fault-edit");
          cap = n;
        }
        const acceptApprovals = asBool(flags["accept-supplied-approvals"], false);
        // With --full-suite, --tests may be left out: the whole suite is run alone.
        const selectedTests = (): string[] => (asBool(flags["full-suite"], false) && !given("tests") ? [] : need("tests").split(","));
        const proposals = personFault ? [] : await proposeFaults(cwd, addonSource, targetRecord);
        const runOptions = () => ({
          fixture_bytes: readFileSync(resolve(cwd, need("fixture"))),
          tests: selectedTests(),
          full_suite: asBool(flags["full-suite"], false),
          source: typeof flags.source === "string" ? flags.source : undefined
        });
        const needsApproval = (candidate: (typeof proposals)[number], index: number | null): boolean => {
          const files = writeProposedOracle(cwd, workspacePaths(cwd).dir, targetRecord, candidate);
          if (!files) return false;
          if (json) printJson({ result: "needs_approval", ...(index === null ? {} : { candidate: index }), ...files });
          else for (const line of renderProposedOracle(files)) out(line);
          return true;
        };

        if (cap === null) {
          const proposedFault = proposals[0] ?? null;
          let supplied: ReturnType<typeof suppliedOracleOf> | null = null;
          if (!given("oracle") && (personFault || proposedFault)) {
            if (proposedFault?.oracle !== undefined) {
              if (acceptApprovals) supplied = suppliedOracleOf(proposedFault);
              else if (needsApproval(proposedFault, null)) return 0;
            }
            if (!supplied) {
              const proposedOracle = await proposeOracle(cwd, addonSource, workspacePaths(cwd).dir, targetRecord);
              if (proposedOracle) {
                if (json) printJson({ result: "needs_approval", ...proposedOracle });
                else for (const line of renderProposedOracle(proposedOracle)) out(line);
                return 0;
              }
            }
          }
          const faultEdit = personEdit ?? proposedFault?.edit;
          res = opProbeFault(
            cwd,
            {
              target_record: targetRecord,
              fault: faultEdit ? "" : (proposedFault?.fault ?? need("fault")),
              ...(faultEdit ? { fault_edit: faultEdit } : {}),
              oracle: supplied?.oracle ?? readJson("oracle"),
              fixture_bytes: readFileSync(resolve(cwd, need("fixture"))),
              tests: selectedTests(),
              witness_bytes: supplied?.witness_bytes ?? readFileSync(resolve(cwd, need("witness"))),
              full_suite: asBool(flags["full-suite"], false),
              source: typeof flags.source === "string" ? flags.source : undefined,
              rationale: typeof flags.rationale === "string" ? flags.rationale : proposedFault?.reason,
              ...(proposedFault?.addon ? { addon: proposedFault.addon } : {}),
              ...(supplied ? { supplied_approval: { via: supplied.via } } : {}),
              allow_proposed_oracle: asBool(flags["allow-proposed-oracle"], false)
            },
            { clock: systemClock }
          );
        } else {
          // Ranked candidates: tried in the add-on's order, up to the caller's cap, until the first one the tests miss.
          if (proposals.length === 0) throw new Error("--max-candidates needs an add-on that proposes faults; none answered");
          const fullSuite = asBool(flags["full-suite"], false);
          if (!json) out(`Trying up to ${Math.min(cap, proposals.length)} of ${proposals.length} proposed faults, in the order given: at most that many probe-fault runs. Stops at the first one ${scopeWords(fullSuite)}.`);
          const outcome = opProbeCandidates(
            cwd,
            {
              target_record: targetRecord,
              proposals,
              cap,
              ...(given("oracle") ? { person_oracle: { oracle: readJson("oracle"), witness_bytes: readFileSync(resolve(cwd, need("witness"))) } } : {}),
              accept_supplied_approvals: acceptApprovals,
              run: runOptions()
            },
            { clock: systemClock }
          );
          if (outcome.kind === "needs_approval") {
            if (json) printJson({ result: "needs_approval", candidate: outcome.candidate, ...outcome.files });
            else for (const line of renderProposedOracle(outcome.files)) out(line);
            return 0;
          }
          if (json) printJson(outcome.chosen ? { ...outcome.chosen, candidates: outcome.summary } : { result: "no_candidate_survived", candidates: outcome.summary });
          else {
            for (const line of renderCandidates(outcome)) out(line);
            if (outcome.chosen) for (const line of renderProbeFault(outcome.chosen)) out(line);
          }
          return 0;
        }
      } catch (e) {
        if (json && (e instanceof ProofRefusalError || e instanceof ProbeFaultRefusal)) {
          printJson({ error: e.message, refusal: e.code });
          return 1;
        }
        throw e;
      }
      if (json) printJson(res);
      else for (const line of renderProbeFault(res)) out(line);
      return 0;
    }

    case "system-probe": {
      const need = (flag: string): string => {
        const value = flags[flag];
        if (typeof value !== "string" || value.trim() === "") throw new Error(`system-probe requires --${flag}`);
        return value;
      };
      const repositories: Record<string, string> = {};
      for (const pair of need("repos").split(",")) {
        const eq = pair.indexOf("=");
        if (eq <= 0 || eq === pair.length - 1) throw new Error(`--repos takes <id>=<checkout> pairs separated by commas; got ${JSON.stringify(pair)}`);
        repositories[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
      let faultEdit: SystemProbeOptions["fault_edit"];
      if (typeof flags["fault-edit"] === "string") {
        try {
          faultEdit = JSON.parse(readFileSync(resolve(cwd, flags["fault-edit"]), "utf8")) as SystemProbeOptions["fault_edit"];
        } catch (e) {
          throw new Error(`--fault-edit ${flags["fault-edit"]} could not be read as JSON: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      try {
        const res = opSystemProbe(
          cwd,
          {
            profile: readFileSync(resolve(cwd, need("profile"))),
            repositories,
            file: need("file"),
            function: need("function"),
            ...(typeof flags.fault === "string" ? { fault: flags.fault } : {}),
            ...(faultEdit ? { fault_edit: faultEdit } : {}),
            ...(typeof flags.tests === "string" ? { tests: flags.tests.split(",").map((file) => file.trim()).filter(Boolean) } : {}),
            ...(typeof flags["expected-behavior"] === "string" ? { expected_behavior: flags["expected-behavior"] } : {}),
            assisted: asBool(flags.assisted, false),
            allow_pull: asBool(flags["allow-pull"], false),
            remove_leftovers: asBool(flags["remove-leftovers"], false),
            ...(typeof flags["store-volume"] === "string" ? { store_volume: flags["store-volume"] } : {})
          },
          { host: dockerSystemHost() }
        );
        if (json) printJson({ result: res.verdict.outcome, run_id: res.run_id, run_dir: res.run_dir, verdict: res.verdict, record: res.record });
        else {
          for (const line of res.lines) out(line);
          out(`Run folder: ${res.run_dir}`);
        }
        return 0;
      } catch (e) {
        if (e instanceof SystemProbeRefusal) {
          if (json) printJson({ error: e.message, refusal: e.code });
          else err(`system-probe refused (${e.code}): ${e.message}`);
          return 1;
        }
        throw e;
      }
    }

    case "export-tests": {
      const fromRun = flags["from-run"];
      if (typeof fromRun !== "string" || fromRun.trim() === "") throw new Error("export-tests requires --from-run");
      try {
        const res = opExportTests(cwd, { from_run: fromRun, source: typeof flags.source === "string" ? flags.source : undefined }, { clock: systemClock });
        if (json) printJson(res);
        else for (const line of renderExportTests(res)) out(line);
        return 0;
      } catch (e) {
        if (json && (e instanceof ProofRefusalError || e instanceof ProbeFaultRefusal)) {
          printJson({ error: e.message, refusal: e.code });
          return 1;
        }
        throw e;
      }
    }

    case "install-github-action": {
      if (flags.yes && flags["dry-run"]) throw new Error("install-github-action takes --yes or --dry-run, not both");
      const text = (flag: string): string | undefined => (typeof flags[flag] === "string" ? (flags[flag] as string) : undefined);
      try {
        const res = opInstallGithubAction({
          repo: resolve(cwd, positionals[0] ?? "."),
          profile_from: text("profile-from") ? resolve(cwd, text("profile-from")!) : undefined,
          base: text("base"),
          version: text("opro-version"),
          build_sha256: text("build"),
          apply: asBool(flags.yes, false),
          uninstall: asBool(flags.uninstall, false),
          ...(flags.deliver === undefined ? {} : { deliver: deliverFlag(flags.deliver) })
        });
        if (json) printJson(res);
        else for (const line of renderInstall(res)) out(line);
        return res.status === "conflict" ? 1 : 0;
      } catch (e) {
        if (json && e instanceof InstallError) {
          printJson({ error: e.message, refusal: "install_invalid" });
          return 1;
        }
        throw e;
      }
    }

    case "draft-test": {
      const need = (flag: string): string => {
        const value = flags[flag];
        if (typeof value !== "string" || value.trim() === "") throw new Error(`draft-test requires --${flag}`);
        return value;
      };
      const optional = (flag: string): string | undefined => (typeof flags[flag] === "string" ? (flags[flag] as string) : undefined);
      try {
        const res = await opDraftTest(
          cwd,
          { from_run: need("from-run"), brief: need("brief"), provider: optional("provider"), model: optional("model"), source: optional("source") },
          { clock: systemClock }
        );
        if (json) printJson(res);
        else for (const line of renderDraftTest(res)) out(line);
        return 0;
      } catch (e) {
        if (json && (e instanceof ProofRefusalError || e instanceof ProbeFaultRefusal)) {
          printJson({ error: e.message, refusal: e.code });
          return 1;
        }
        throw e;
      }
    }

    case "publish-tests": {
      const need = (flag: string): string => {
        const value = flags[flag];
        if (typeof value !== "string" || value.trim() === "") throw new Error(`publish-tests requires --${flag}`);
        return value;
      };
      if (flags.yes === true && flags["dry-run"] === true) throw new Error("publish-tests takes --yes or --dry-run, not both");
      const res = await opPublishTests({
        ...(typeof flags["from-run"] === "string" ? { from_run: resolve(cwd, flags["from-run"]) } : {}),
        ...(typeof flags["from-actions"] === "string" ? { from_actions: resolve(cwd, flags["from-actions"]) } : {}),
        repo: need("repo"),
        base: need("base"),
        ...(typeof flags.merged === "string" ? { merged: flags.merged } : {}),
        yes: flags.yes === true,
        ...(typeof flags.out === "string" ? { out: resolve(cwd, flags.out) } : {}),
        ...(typeof flags.summary === "string" ? { summary_path: resolve(cwd, flags.summary) } : {})
      });
      if (json) printJson(res);
      else for (const line of renderPublishTests(res)) out(line);
      return 0;
    }

    case "actions-run": {
      const need = (flag: string): string => {
        const value = flags[flag];
        if (typeof value !== "string" || value.trim() === "") throw new Error(`actions-run requires --${flag}`);
        return value;
      };
      const res = opActionsRun(
        {
          event_name: need("event-name"),
          event_path: resolve(cwd, need("event")),
          profile_path: resolve(cwd, need("profile")),
          repo: resolve(cwd, need("repo")),
          out: resolve(cwd, need("out")),
          summary_path: typeof flags.summary === "string" ? resolve(cwd, flags.summary) : undefined
        },
        { clock: systemClock }
      );
      if (json) printJson(res);
      else for (const line of renderActionsRun(res)) out(line);
      return res.status === "error" ? 1 : 0;
    }

    case "test-brief":
    case "verify-test": {
      const need = (flag: string): string => {
        const value = flags[flag];
        if (typeof value !== "string" || value.trim() === "") throw new Error(`${command} requires --${flag}`);
        return value;
      };
      try {
        if (command === "test-brief") {
          const res = opTestBrief(cwd, { from_run: need("from-run"), source: typeof flags.source === "string" ? flags.source : undefined, ...(typeof flags["add-to"] === "string" ? { add_to: flags["add-to"] } : {}) }, { provider: typeof flags.provider === "string" ? flags.provider : undefined });
          if (json) printJson(res);
          else for (const line of renderTestBrief(res)) out(line);
          return 0;
        }
        const assertionPath = need("assertion");
        let assertion: unknown;
        try {
          assertion = JSON.parse(readFileSync(resolve(cwd, assertionPath), "utf8"));
        } catch (e) {
          throw new Error(`--assertion ${String(flags.assertion)} could not be read as JSON: ${e instanceof Error ? e.message : String(e)}`);
        }
        const res = opVerifyTest(
          cwd,
          {
            from_run: need("from-run"),
            brief: need("brief"),
            candidate_bytes: readFileSync(resolve(cwd, need("candidate"))),
            assertion,
            source: typeof flags.source === "string" ? flags.source : undefined
          },
          { clock: systemClock }
        );
        if (json) printJson(res);
        else for (const line of renderVerifyTest(res)) out(line);
        return 0;
      } catch (e) {
        if (json && (e instanceof ProofRefusalError || e instanceof ProbeFaultRefusal)) {
          printJson({ error: e.message, refusal: e.code });
          return 1;
        }
        throw e;
      }
    }

    case "score": {
      const res = opScore(cwd);
      if (json) printJson(res);
      else {
        out(`Test-evidence score: ${res.overall}/100  (${res.band})`);
        const d = res.denominator;
        out(
          `Coverage measured over ${d.total} behavior(s) — ${d.code_export} functions/classes in your code, ` +
            `${d.requirement_template} from requirements, ${d.markdown_requirement} from docs` +
            (d.excluded_test_inferred > 0 ? `; ${d.excluded_test_inferred} guessed from test names (not counted)` : "") +
            (d.unattributed > 0 ? `; ${d.unattributed} unclassified (see graph.json)` : "")
        );
        out("Breakdown:");
        for (const [k, v] of Object.entries(res.breakdown)) out(`  ${bar(v as number)}  ${(v as number).toFixed(2)}  ${k}`);
        out("What would raise it:");
        for (const m of res.missing_evidence) out(`  - ${m}`);
      }
      return 0;
    }

    case "gaps": {
      const res = opGaps(cwd, {
        limit: typeof flags.limit === "string" ? Number.parseInt(flags.limit, 10) : undefined,
        min_priority: typeof flags["min-priority"] === "string" ? flags["min-priority"] : undefined
      });
      if (json) printJson(res);
      else {
        out(`Test gaps (${res.gaps.length} of ${res.total_behaviors} behaviors):`);
        for (const w of res.warnings ?? []) out(`  warning: ${w}`);
        if (res.guidance) out(`  ${res.guidance}`);
        for (const g of res.gaps) {
          out(`  [${g.priority}] ${g.title}  (${g.external_id})`);
          out(`      evidence: ${g.test_evidence}, acceptance criteria: ${g.has_acceptance_criteria}`);
          out(`      ${g.reason} -> ${g.recommended_action}`);
        }
        if (res.top_risk_gaps?.length) {
          out("");
          out("Top risk-ranked code gaps (prioritization only; does not change coverage):");
          for (const g of res.top_risk_gaps) {
            out(`  [risk ${g.risk_score.toFixed(1)}] ${g.title}  (${g.external_id})`);
            out(`      ${g.file}`);
            out(`      refs: ${g.incoming_refs}, churn: ${g.git_churn}, entry point: ${g.entry_point ? "yes" : "no"}`);
            out(`      ${g.reasons.join("; ")}`);
          }
        }
      }
      return 0;
    }

    case "record": {
      const res = opRecordRun(cwd, {
        target_symbol: typeof flags["target-symbol"] === "string" ? flags["target-symbol"] : undefined,
        target_id: typeof flags.target === "string" ? flags.target : undefined,
        source: typeof flags.source === "string" ? flags.source : undefined,
        test_path: typeof flags.test === "string" ? flags.test : undefined,
        agent_pass: flags["agent-pass"] === undefined ? undefined : asBool(flags["agent-pass"], false),
        vacuous: asBool(flags.vacuous, false),
        evidence_ids: asList(flags["evidence-ids"]),
        provider: typeof flags.provider === "string" ? flags.provider : undefined,
        model: typeof flags.model === "string" ? flags.model : undefined,
        prompt_version: typeof flags["prompt-version"] === "string" ? flags["prompt-version"] : undefined,
        run_id: typeof flags["run-id"] === "string" ? flags["run-id"] : undefined
      });
      if (json) printJson(res);
      else {
        out(`Recorded run: ${res.record.run_id}`);
        out(`  target:      ${res.record.target_symbol}`);
        out(`  status:      ${res.record.status}`);
        out(`  closed:      ${res.record.closed}`);
        if (res.record.reprove_mode) out(`  reprove:     ${res.record.reprove_mode}`);
        out(`  agent_pass:  ${res.record.agent_pass ?? "unknown"} (advisory)`);
        out(`  new edges:   ${res.record.new_edges.length}`);
        for (const e of res.record.new_edges.slice(0, 5)) out(`    ${e}`);
        out(`  ledger:      ${res.ledger_path}`);
      }
      return 0;
    }

    case "prove": {
      const replacementMode =
        flags["replacement-mode"] === undefined
          ? undefined
          : flags["replacement-mode"] === "return-json" || flags["replacement-mode"] === "promise-json"
            ? flags["replacement-mode"]
            : undefined;
      if (flags["replacement-mode"] !== undefined && !replacementMode) {
        throw new Error("--replacement-mode must be one of: return-json, promise-json");
      }
      const proofRunner =
      flags.runner === undefined ? undefined : flags.runner === "auto" || flags.runner === "vitest" || flags.runner === "jest" || flags.runner === "mocha" || flags.runner === "node:test" || flags.runner === "pytest" ? flags.runner : undefined;
    if (flags.runner !== undefined && !proofRunner) {
      throw new Error("--runner must be one of: auto, vitest, jest, mocha, node:test, pytest");
      }
      const targetRecord = readTargetRecordFlag(cwd, flags["target-record"]);
      const recordSymbol: unknown = (targetRecord as { identity?: { symbol_id?: unknown } } | undefined)?.identity?.symbol_id;
      // The fault as one exact edit inside the function, in place of a whole-body replacement.
      let proveEdit: FaultEditInput | undefined;
      if (typeof flags["fault-edit"] === "string" && flags["fault-edit"].trim() !== "") {
        if (typeof flags.replacement === "string" && flags.replacement.trim() !== "") throw new Error("prove takes --replacement or --fault-edit, not both");
        let editJson: unknown;
        try {
          editJson = JSON.parse(readFileSync(resolve(cwd, flags["fault-edit"]), "utf8"));
        } catch (e) {
          throw new Error(`--fault-edit ${flags["fault-edit"]} could not be read as JSON: ${e instanceof Error ? e.message : String(e)}`);
        }
        const checkedEdit = checkFaultEditInput(editJson);
        if (!checkedEdit.ok) throw new Error(`--fault-edit: ${checkedEdit.message}`);
        proveEdit = checkedEdit.input;
      }
      const proveOpts: Omit<DynamicProofOptions, "preview"> = {
        ...(proveEdit ? { fault_edit: proveEdit } : {}),
        // A private method, getter or helper of the target's file as the place of the edit.
        ...(typeof flags.member === "string" && flags.member.trim() !== "" ? { member: flags.member.trim() } : {}),
        target_symbol:
          typeof flags["target-symbol"] === "string"
            ? flags["target-symbol"]
            : typeof flags.target !== "string" && typeof recordSymbol === "string"
              ? recordSymbol
              : undefined,
        target_id: typeof flags.target === "string" ? flags.target : undefined,
        source: typeof flags.source === "string" ? flags.source : undefined,
        test_path: typeof flags.test === "string" ? flags.test : "",
        test_run: typeof flags["test-run"] === "string" ? flags["test-run"] : undefined,
        target_path: typeof flags["target-file"] === "string" ? flags["target-file"] : undefined,
        method: typeof flags.method === "string" ? flags.method : undefined,
        replacement: proveEdit ? undefined : typeof flags.replacement === "string" ? flags.replacement : "",
        replacement_mode: replacementMode,
        runner: proofRunner,
        timeout_ms: numericFlag(flags["timeout-ms"]),
        link_node_modules: asBool(flags["link-node-modules"], false),
        vitest_config: typeof flags["vitest-config"] === "string" ? flags["vitest-config"] : undefined,
        jest_config: typeof flags["jest-config"] === "string" ? flags["jest-config"] : undefined,
        test_env: asList(flags["test-env"]),
        // The repository's build as plain words, run in each isolated copy after the fault (nothing goes through a shell).
        ...(typeof flags.build === "string" && flags.build.trim() !== "" ? { build: flags.build.trim().split(/\s+/) } : {}),
        build_timeout_ms: numericFlag(flags["build-timeout-ms"]),
        run_id: typeof flags["run-id"] === "string" ? flags["run-id"] : undefined,
        ...(targetRecord !== undefined ? { target_record: targetRecord } : {})
      };
      let res: DynamicProofResult | DynamicProofPreview | DynamicProofUncredited;
      try {
        // --preview: the diff the mutation would make, and nothing else (no test run, no ledger record).
        res = asBool(flags.preview, false) ? opDynamicProof(cwd, { ...proveOpts, preview: true }) : (opDynamicProof(cwd, proveOpts) as DynamicProofResult | DynamicProofUncredited);
      } catch (e) {
        // A named refusal keeps its code in the JSON error envelope.
        if (json && e instanceof ProofRefusalError) {
          printJson({ error: e.message, refusal: e.code });
          return 1;
        }
        throw e;
      }
      if ("preview" in res) {
        if (json) printJson(res);
        else process.stdout.write(res.diff);
        return 0;
      }
      if ("credited" in res) {
        // The edit lay in a private member and the proof is not recorded for the public function.
        if (json) printJson(res);
        else {
          out(`Dynamic proof: not recorded`);
          out(`  target:      ${res.target_symbol}`);
          out(`  member:      ${res.member}`);
          out(`  oracle:      ${res.oracle.status}${res.oracle.reason ? ` (${res.oracle.reason})` : ""}`);
          out(`  credit:      ${res.credit_reason}`);
        }
        return 0;
      }
      if (json) printJson(res);
      else {
        out(`Dynamic proof: ${res.record.run_id}`);
        out(`  target:      ${res.record.target_symbol}`);
        out(`  status:      ${res.record.status}`);
        out(`  closed:      ${res.record.closed}`);
        out(`  oracle:      ${res.oracle.status}${res.oracle.reason ? ` (${res.oracle.reason})` : ""}`);
        if ((res.oracle as { reach?: string }).reach === "never_ran" && typeof flags.build !== "string") out(`  hint:        ${BUILD_HINT}`);
        out(`  test:        ${res.record.dynamic_proof?.test_path ?? "unknown"}`);
        out(`  runner:      ${res.record.dynamic_proof?.runner ?? "unknown"}`);
        out(`  ledger:      ${res.ledger_path}`);
      }
      return 0;
    }

    case "prove-loop": {
      const replacementMode =
        flags["replacement-mode"] === undefined
          ? undefined
          : flags["replacement-mode"] === "return-json" || flags["replacement-mode"] === "promise-json"
            ? flags["replacement-mode"]
            : undefined;
      if (flags["replacement-mode"] !== undefined && !replacementMode) {
        throw new Error("--replacement-mode must be one of: return-json, promise-json");
      }
      const proofRunner =
      flags.runner === undefined ? undefined : flags.runner === "auto" || flags.runner === "vitest" || flags.runner === "jest" || flags.runner === "mocha" || flags.runner === "node:test" || flags.runner === "pytest" ? flags.runner : undefined;
    if (flags.runner !== undefined && !proofRunner) {
      throw new Error("--runner must be one of: auto, vitest, jest, mocha, node:test, pytest");
      }
      // The loop always runs the test and writes the ledger: a diff-only run is `opro prove --preview`.
      if (flags.preview !== undefined) {
        throw new Error("--preview is not available for prove-loop, which always runs the test; use `opro prove --preview` to see the diff only.");
      }
      // The record is loaded and passed exactly as `opro prove` does it.
      const targetRecord = readTargetRecordFlag(cwd, flags["target-record"]);
      const recordSymbol: unknown = (targetRecord as { identity?: { symbol_id?: unknown } } | undefined)?.identity?.symbol_id;
      const loopOpts: ProveLoopOptions = {
        target_symbol:
          typeof flags["target-symbol"] === "string"
            ? flags["target-symbol"]
            : typeof flags.target !== "string" && typeof recordSymbol === "string"
              ? recordSymbol
              : undefined,
        target_id: typeof flags.target === "string" ? flags.target : undefined,
        source: typeof flags.source === "string" ? flags.source : undefined,
        test_path: typeof flags.test === "string" ? flags.test : "",
        test_run: typeof flags["test-run"] === "string" ? flags["test-run"] : undefined,
        target_path: typeof flags["target-file"] === "string" ? flags["target-file"] : undefined,
        method: typeof flags.method === "string" ? flags.method : undefined,
        replacement: typeof flags.replacement === "string" ? flags.replacement : "",
        replacement_mode: replacementMode,
        runner: proofRunner,
        timeout_ms: numericFlag(flags["timeout-ms"]),
        link_node_modules: asBool(flags["link-node-modules"], false),
        vitest_config: typeof flags["vitest-config"] === "string" ? flags["vitest-config"] : undefined,
        jest_config: typeof flags["jest-config"] === "string" ? flags["jest-config"] : undefined,
        test_env: asList(flags["test-env"]),
        // The repository's build as plain words, run in each isolated copy after the fault (nothing goes through a shell).
        ...(typeof flags.build === "string" && flags.build.trim() !== "" ? { build: flags.build.trim().split(/\s+/) } : {}),
        build_timeout_ms: numericFlag(flags["build-timeout-ms"]),
        run_id: typeof flags["run-id"] === "string" ? flags["run-id"] : undefined,
        setup_commands: collectSetupCommands(rest),
        setup_timeout_ms: numericFlag(flags["setup-timeout-ms"]),
        ...(targetRecord !== undefined ? { target_record: targetRecord } : {})
      };
      let res;
      try {
        res = opProveLoop(cwd, loopOpts);
      } catch (e) {
        // A named refusal keeps its code in the JSON error envelope, as for `opro prove`.
        if (json && e instanceof ProofRefusalError) {
          printJson({ error: e.message, refusal: e.code });
          return 1;
        }
        throw e;
      }
      if (json) printJson(res);
      else if ("status" in res) {
        out("Prove-loop: unrunnable (oracle not run; ledger untouched)");
        out(`  reason:      ${res.reason}`);
      } else {
        out(`Dynamic proof: ${res.record.run_id}`);
        out(`  target:      ${res.record.target_symbol}`);
        out(`  status:      ${res.record.status}`);
        out(`  closed:      ${res.record.closed}`);
        out(`  oracle:      ${res.oracle.status}${res.oracle.reason ? ` (${res.oracle.reason})` : ""}`);
        if ((res.oracle as { reach?: string }).reach === "never_ran" && typeof flags.build !== "string") out(`  hint:        ${BUILD_HINT}`);
        out(`  test:        ${res.record.dynamic_proof?.test_path ?? "unknown"}`);
        out(`  runner:      ${res.record.dynamic_proof?.runner ?? "unknown"}`);
        out(`  ledger:      ${res.ledger_path}`);
        if (res.behavior_coverage_path) out(`  behavior report: ${res.behavior_coverage_path}`);
      }
      return 0;
    }

    case "recipe": {
      const recipe = positionals[0];
      if (recipe !== "db-sqljs") {
        throw new Error("recipe supports: db-sqljs. Usage: opro recipe db-sqljs --target-symbol sym:<file>#<Class>.<method> --entity <file>#<Entity> --out orangepro_generated/<name>.sqljs.spec.ts");
      }
      const res = opRecipeDbSqljs(cwd, {
        target_symbol: typeof flags["target-symbol"] === "string" ? flags["target-symbol"] : "",
        entity: typeof flags.entity === "string" ? flags.entity : "",
        out: typeof flags.out === "string" ? flags.out : "",
        source: typeof flags.source === "string" ? flags.source : undefined,
        seed_field: typeof flags["seed-field"] === "string" ? flags["seed-field"] : undefined
      });
      if (json) printJson(res);
      else {
        out(`Recipe db-sqljs: wrote ${res.spec_rel}`);
        out(`  target:        ${res.target_symbol}`);
        out(`  entity:        ${res.entity_id}`);
        out(`  runner:        ${res.runner} (config ${res.vitest_config})`);
        out(`  setup profile: ${res.profile.id} (${res.profile.confidence})`);
        out(`  next (prove):  opro prove-loop --target-symbol ${res.target_symbol} --source <src> --test ${res.spec_rel} --replacement "${res.genuine_mutation.replacement}" --runner vitest --link-node-modules`);
        out(`  DB-3 guard:    equivalent mutation \`${res.equivalent_mutation.replacement}\` must SURVIVE (non-Proven).`);
      }
      return 0;
    }

    case "stats": {
      const res = opStats(cwd);
      if (json) printJson(res);
      else {
        out(`Gap-fill kept rate: ${res.quality_adjusted_kept_rate}% (${res.reproven}/${res.attempted})`);
        out(`  unproven:                ${res.unproven}`);
      out(`  legacy statically-linked: ${res.already_proven}`);
        out(`  generated unverifiable:  ${res.generated_unverifiable}`);
        out(`  ledger:                  ${res.ledger_path}`);
      }
      return 0;
    }

    case "rtm": {
      const rawFormat = typeof flags.format === "string" ? flags.format : "md";
      const format = rawFormat === "csv" || rawFormat === "json" ? rawFormat : "md";
      const explicitLimit = numericFlag(flags.limit);
      const res = opRtm(cwd, {
        format,
        outputPath: typeof flags.out === "string" ? flags.out : undefined,
        baseRef: typeof flags.base === "string" ? flags.base : undefined,
        statuses: asList(flags.status),
        limit: explicitLimit ?? (format === "md" ? DEFAULT_MARKDOWN_RTM_LIMIT : undefined)
      });
      if (json) printJson(res);
      else {
        out(`Wrote RTM: ${res.rtm_path}`);
        if (res.rows.length < res.summary.total) {
          out(`  rows:        ${res.rows.length}/${res.summary.total} shown (Markdown capped; use --format json or --format csv for full machine-readable RTM)`);
        }
        out(`  Total:                 ${res.summary.total}`);
        out(`  Proven:                ${res.summary.proven}`);
        out(`  Runs under tests:      ${res.summary.runtime_covered}`);
        out(`  Linked:                ${res.summary.associated}`);
        out(`  No linked test:         ${res.summary.no_link}`);
        out(`  reproven:    ${res.summary.reproven_this_run}`);
        out(`  kept-rate:   ${res.summary.kept_rate}% (${res.summary.reproven_this_run}/${res.summary.attempted})`);
        if (res.scope?.guidance) out(`  scope:       ${res.scope.guidance}`);
      }
      return 0;
    }

    case "ai-links": {
      const clearProgress = !json ? installCliProgress("ai-links") : () => undefined;
      let res;
      try {
        res = await opAiLinks(cwd, {
          apply: asBool(flags.apply, false),
          all: asBool(flags.all, false),
          provider: typeof flags.provider === "string" ? flags.provider : undefined,
          model: typeof flags.model === "string" ? flags.model : undefined,
          maxBehaviors: numericFlag(flags["max-behaviors"]),
          symbolsPerBehavior: numericFlag(flags["symbols-per-behavior"]),
          maxPromptTokens: numericFlag(flags["max-prompt-tokens"])
        });
      } finally {
        clearProgress();
      }
      if (json) printJson(res);
      else if (res.mode === "apply") {
        out(`Applied AI candidate links: ${res.applied_links}`);
        out(`  staged file: ${res.ai_links_path}`);
        out(`  candidate edges: ${res.candidate_edges_before} -> ${res.candidate_edges_after}`);
        out(`  AI-linked:       ${res.ai_linked.behaviors} behavior(s), ${res.ai_linked.symbols} symbol(s), ${res.ai_linked.links} weak link(s) — not coverage`);
        if (res.skipped_links) out(`  skipped: ${res.skipped_links}`);
        for (const w of res.warnings) out(`  warning: ${w}`);
      } else {
        out(`Staged AI candidate links: ${res.links}`);
        out(`  staged file: ${res.ai_links_path}`);
        out(`  scope: ${asBool(flags.all, false) ? "all" : "gaps"}`);
        out(`  selected behaviors: ${res.selected_behaviors}`);
        out(`  candidate symbols:  ${res.candidate_symbols}${res.total_symbols ? ` of ${res.total_symbols}` : ""}`);
        out("  sent to AI:       behavior + CodeSymbol metadata shortlists (ids/titles/signatures only; no source bodies)");
        if (res.batch_count !== undefined) out(`  batches: ${res.completed_batches ?? 0}/${res.batch_count}`);
        if (res.skipped_behaviors) out(`  skipped behaviors: ${res.skipped_behaviors}`);
        out(`  cache hit: ${res.cache_hit}`);
        if (res.dropped_links) out(`  dropped: ${res.dropped_links}`);
        for (const w of res.warnings) out(`  warning: ${w}`);
        if (modelUsageLine(res.model_usage)) out(`  ${modelUsageLine(res.model_usage)}`);
        out("Next: run `opro ai-links --apply` to merge weak candidate links into the local graph.");
      }
      return 0;
    }

    case "ai-flows": {
      const clearProgress = !json ? installCliProgress("ai-flows") : () => undefined;
      let res;
      try {
        res = await opAiFlows(cwd, {
          apply: asBool(flags.apply, false),
          provider: typeof flags.provider === "string" ? flags.provider : undefined,
          model: typeof flags.model === "string" ? flags.model : undefined
        });
      } finally {
        clearProgress();
      }
      if (json) printJson(res);
      else if (res.mode === "apply") {
        out(`Applied AI candidate flows: ${res.applied_flows} — a verify-these worklist, never evidence`);
        out(`  staged file: ${res.ai_flows_path}`);
        out(`  proposed ${res.rejections.proposed} -> accepted ${res.rejections.accepted} (missing anchor ${res.rejections.rejected_missing_anchor}, unresolved hop ${res.rejections.rejected_unresolved_hop}, cycle ${res.rejections.rejected_cycle}, over cap ${res.rejections.rejected_over_cap}, duplicate ${res.rejections.rejected_duplicate}, malformed ${res.rejections.rejected_malformed})`);
        out("  stored under analysis.candidate_flows only; deterministic flows, tiers, and Proven are untouched");
        if (res.behavior_coverage_path) out(`  behavior report: ${res.behavior_coverage_path}`);
        for (const w of res.warnings) out(`  warning: ${w}`);
      } else {
        out(`Staged AI candidate flows: ${res.flows}`);
        out(`  staged file: ${res.ai_flows_path}`);
        out(`  closed anchor set: ${res.entry_points} entry point(s), ${res.anchor_symbols} symbol(s)`);
        out("  sent to AI: entry-point + CodeSymbol metadata (ids/titles/files only; no source bodies)");
        out(`  proposed ${res.rejections.proposed} -> accepted ${res.rejections.accepted}`);
        out(`  cache hit: ${res.cache_hit}`);
        for (const w of res.warnings) out(`  warning: ${w}`);
        if (modelUsageLine(res.model_usage)) out(`  ${modelUsageLine(res.model_usage)}`);
        out("Next: run `opro ai-flows --apply` to store candidate flows under analysis.candidate_flows (ai_suggested, never counted as flows/evidence).");
      }
      return 0;
    }

    case "generate": {
      // Detached child of a `--background` launch: run the resolved job and exit.
      // (Targets/provider are already resolved by the parent and passed as flags.)
      if (flags["__run-detached"] && typeof flags["job-id"] === "string") {
        const detSingle = asBool(flags.single, false);
        await runGenerateJob(
          cwd,
          flags["job-id"],
          {
            target_ids: asList(flags.target),
            framework: typeof flags.framework === "string" ? flags.framework : undefined,
            limit: typeof flags.limit === "string" ? Number.parseInt(flags.limit, 10) : undefined,
            provider: typeof flags.provider === "string" ? flags.provider : undefined,
            model: typeof flags.model === "string" ? flags.model : undefined,
            input_mode: detSingle && asBool(flags.raw, false) ? "raw_prompt" : "graph_grounded",
            prompt_version: (flags["prompt-version"] === "v5" ? "v5" : "v2") as GenerateOptions["prompt_version"]
          },
          undefined,
          detSingle ? "single" : "compare"
        );
        return 0;
      }
      let provider = typeof flags.provider === "string" ? flags.provider : undefined;
      let model = typeof flags.model === "string" ? flags.model : undefined;
      // No explicit flags? Fall back to the saved `opro setup` default, then to
      // an interactive picker (TTY only, nothing else configured).
      if (!provider && !model) {
        const saved = getModelDefault(cwd);
        if (saved) {
          provider = saved.provider;
          model = saved.model;
        }
      }
      const envConfigured =
        resolveProviderConfig(process.env) !== null ||
        /^(1|true|yes)$/i.test(String(process.env.ORANGEPRO_ALLOW_DETERMINISTIC ?? ""));
      if (!provider && !model && !envConfigured && !json && Boolean(process.stdin.isTTY)) {
        const sel = await pickProviderInteractively();
        if (sel) {
          provider = sel.provider;
          model = sel.model;
        }
      }
      const PROVIDERS = ["openai", "anthropic", "ollama", "deterministic"];
      if (provider && !PROVIDERS.includes(provider)) {
        err(`Unknown provider '${provider}'. Use one of: ${PROVIDERS.join(", ")}.`);
        return 2;
      }
      // PR / branch / base scoped generation: restrict targets to the behaviors a
      // diff touches (never fabricates impact when there is no usable diff).
      let diffTargets: string[] | undefined;
      let base = typeof flags.base === "string" ? flags.base : undefined;
      const wantChanged = asBool(flags.changed, false);
      const prRaw = flags.pr;

      // --pr <n>: one command — check out the PR via gh, re-analyze it, target its diff.
      if (prRaw !== undefined) {
        const prNum = typeof prRaw === "string" ? Number.parseInt(prRaw, 10) : NaN;
        if (!Number.isInteger(prNum) || prNum <= 0) {
          const m = "`--pr` needs a PR number, e.g. `opro generate --pr 123`.";
          if (json) printJson({ error: m });
          else err(m);
          return 2;
        }
        // `--pr` mutates the working tree (gh pr checkout + git fetch). It is the
        // opt-in escape hatch; the non-mutating default is `--base <ref>`. Require
        // explicit confirmation: --yes/--force, or an interactive y/N prompt.
        // Non-TTY / --json / MCP without a flag never auto-confirm.
        const confirmedByFlag = asBool(flags.yes, false) || asBool(flags.force, false);
        let confirmed = confirmedByFlag;
        if (!confirmed && !json && Boolean(process.stdin.isTTY)) {
          out(`⚠ --pr ${prNum} runs \`gh pr checkout ${prNum}\` and \`git fetch\` — this switches your working tree to the PR branch.`);
          confirmed = await confirmTTY(`Check out PR #${prNum} now? [y/N] `);
          if (!confirmed) {
            out("Cancelled — no checkout. Tip: use `--base <ref>` to diff the PR without checking it out.");
            return 0;
          }
        }
        const pr = resolvePrCheckout(cwd, prNum, { confirmed });
        if (pr.status !== "ok") {
          if (json) printJson({ status: pr.status, base_ref: pr.base_ref, guidance: pr.guidance, generated_tests: [] });
          else {
            out(
              pr.status === "needs_confirmation"
                ? `Confirmation required for --pr ${prNum} (no changes made).`
                : `Cannot check out PR #${prNum} (${pr.status}).`
            );
            if (pr.guidance) out(pr.guidance);
          }
          return 0;
        }
        if (!json) {
          out(`Checked out PR #${pr.pr}${pr.base_ref ? ` (base ${pr.base_ref})` : ""}.`);
          err("Re-analyzing the checked-out PR so the graph matches it…");
        }
        opAnalyze(cwd, { source: "." });
        base = base ?? pr.base_ref;
      }

      // Resolve diff targets when scoping by --base / --pr / --changed (current branch).
      if (base !== undefined || wantChanged || prRaw !== undefined) {
        const dt = resolveDiffTargets(cwd, base);
        if (dt.status !== "ok") {
          if (json) printJson({ status: dt.status, base_ref: dt.base_ref, guidance: dt.guidance, generated_tests: [] });
          else {
            out(`No diff generation (${dt.status}) vs ${dt.base_ref}.`);
            if (dt.guidance) out(dt.guidance);
          }
          return 0;
        }
        if (!dt.target_ids.length) {
          if (json) printJson({ status: "no_behaviors", base_ref: dt.base_ref, guidance: dt.guidance, generated_tests: [] });
          else out(dt.guidance ?? `The diff vs ${dt.base_ref} touched no tracked behaviors.`);
          return 0;
        }
        diffTargets = dt.target_ids;
        base = dt.base_ref;
        if (!json) {
          // Count + a short preview, not the full id dump (a big PR can match many).
          const preview = dt.target_ids.slice(0, 5).join(", ");
          const more = dt.target_ids.length > 5 ? ` … (+${dt.target_ids.length - 5} more; use --json for the full list)` : "";
          out(`Diff vs ${dt.base_ref}: targeting ${dt.target_ids.length} affected behavior(s): ${preview}${more}`);
        }
      }
      // Full target list is surfaced under --json (the human path prints a preview).
      const diffMeta = diffTargets ? { base_ref: base, target_ids: diffTargets } : {};
      const promptVersion = flags["prompt-version"] === "v5" ? "v5" : "v2";
      const genOpts: GenerateOptions & { provider?: string; model?: string } = {
        target_ids: diffTargets ?? (asList(flags.target) || (typeof flags.target === "string" ? [flags.target] : undefined)),
        framework: typeof flags.framework === "string" ? flags.framework : undefined,
        limit: typeof flags.limit === "string" ? Number.parseInt(flags.limit, 10) : undefined,
        provider,
        model,
        prompt_version: promptVersion
      };
      // Background mode: detach the long run and return immediately so an agentic
      // tool isn't blocked. Works for the A/B path AND --single (agent mode). The
      // job writes results + status to .orangepro/jobs/ and notifies on completion.
      if (asBool(flags.background, false)) {
        const entry = process.argv[1] ?? "";
        if (!entry.endsWith(".js")) {
          // Dev runtime (tsx running a .ts entry): a detached `node <entry.ts>` can't
          // resolve the .js import specifiers and would die as a stuck 'queued' ghost.
          // Run in the foreground instead of lying about a launch.
          err("--background needs the built CLI (run `npm run build`, or use the installed `opro`); running in the foreground.");
        } else {
          const bgSingle = !asBool(flags.compare, false);
          const launched = launchBackgroundGenerate(cwd, genOpts, { single: bgSingle, raw: asBool(flags.raw, false) });
          if (json) printJson({ status: "started", mode: bgSingle ? "single" : "compare", ...launched });
          else {
            out(`Started background ${bgSingle ? "single (agent-mode)" : "A/B"} generation — job ${launched.job_id}.`);
            out(`  log:    ${launched.log_path}`);
            out(`  status: opro jobs ${launched.job_id}`);
            out(`  list:   opro jobs`);
          }
          return 0;
        }
      }
      // Live progress to stderr for interactive runs — generation makes several
      // sequential model calls and otherwise looks hung (esp. reasoning models).
      const clearProgress = !json ? installCliProgress("generate") : () => undefined;
      if (!json) {
        err("Generating… model calls run one after another; this can take a bit with reasoning models (gpt-5/o-series).");
      }
      if (asBool(flags.compare, false)) {
        // --compare: both arms (prompt-only vs graph-grounded) plus a judge, and a fresh report.
        // Said before the run, because it multiplies the model calls --limit stands for.
        if (!json) {
          err(`--compare: makes two suites of up to ${genOpts.limit === 1 ? "1 test" : `${genOpts.limit ?? "the default number of"} tests`} (--limit), one graph-grounded and one prompt-only, then a judge scores them: about three times the model use of a plain run. The total used is printed at the end.`);
        }
        let cmp: Awaited<ReturnType<typeof opCompare>>;
        try {
          cmp = await opCompare(cwd, genOpts);
        } finally {
          clearProgress();
        }
        const noTests =
          cmp.baseline.generated_tests.length === 0 && cmp.grounded.generated_tests.length === 0;
        // Skip the report when there is nothing to compare — an all-zero report reads
        // as "broken" rather than "no testable behaviors yet".
        const report = cmp.model_provider !== "none" && !noTests ? writeCompareReport(cwd, cmp) : undefined;
        if (json) printJson({ ...cmp, ...(report ?? {}), ...diffMeta });
        else {
          printComparison(cmp);
          if (report) {
            out(`\nLocal KG tests:  ${report.local_kg_tests_path}   ← runnable, KEEP these`);
            out(`Local KG (JSON): ${report.local_kg_json_path}   ← structured cases`);
            out(`Baseline tests:  ${report.baseline_tests_path}   ← runnable, comparison-only`);
            out(`Baseline (JSON): ${report.baseline_json_path}   ← structured cases`);
            out(`Report:          ${report.report_path}`);
            out(`Report (JSON):   ${report.report_json_path}`);
          }
          if (modelUsageLine(cmp.model_usage)) out(`\n${modelUsageLine(cmp.model_usage)}`);
        }
        return 0;
      }
      // Default: one suite, graph-grounded (and the tests are saved to the local graph).
      let res;
      try {
        res = await opGenerate(cwd, {
          ...genOpts,
          input_mode: asBool(flags.raw, false) ? "raw_prompt" : "graph_grounded"
        });
      } finally {
        clearProgress();
      }
      if (json) printJson({ ...res, run_hints: runnableRunHintsFor(res.generated_tests, cwd), ...diffMeta });
      else {
        if (res.model_provider === "none") out("No tests generated: no model provider configured (see guidance below).");
        else out(`Generated ${res.generated_tests.length} test(s) via ${res.model_provider}/${res.model_name} (repo files written: ${res.wrote_repo_files})`);
        if (res.model_provider !== "none" && res.generated_tests.length === 0) printNoAnchorsHelp();
        const evById = new Map(res.evidence.map((e) => [e.generated_test_id, e]));
        res.generated_tests.forEach((t, i) => {
          const path = suggestedTestPath(t, i);
          const ev = evById.get(t.id);
          out(`\n● ${t.title}  [${t.test_type} / ${t.framework_hint}]${t.bucket ? `  {${t.bucket}}` : ""}  id=${t.id}`);
          out(`  grounded by: ${t.grounding.entity_ids.join(", ") || "—"}`);
          out(`  source refs: ${t.grounding.source_refs.join(", ") || "—"}`);
          if (ev) {
            out(
              `  validated:   ${ev.validated_count}/${ev.evidence.length} citation(s) resolve to the graph; ${ev.proof_count} hard/reviewed citation${ev.has_proof ? "" : "  ⚠ no hard citation — verify before trusting"}`
            );
          }
          out(`  weak/candidate evidence used: ${t.weak_evidence_used ? "yes" : "no"}`);
          if (t.grounding.import_provenance) out(`  import:      ${t.grounding.import_provenance}`);
          out(`  write to:    ${path}`);
          if (t.runnable === false) {
            // Degrade honestly: a non-runnable draft gets NO run command and a
            // visible diagnostic instead of pretending it is ready to run.
            out(`  ⚠ DRAFT (not runnable): ${t.unresolved_reason ?? "fix the subject import before running."}`);
          } else {
            out(`  run:         ${suggestedRunCommand(t.framework_hint, path, cwd)}`);
          }
          out(indent(t.body));
        });
        if (res.generated_tests.length) {
          const s = res.evidence_summary;
          out(
            `\nProvenance: ${s.tests_with_proof}/${s.tests} test(s) cite hard/reviewed evidence for grounding` +
              (s.invalid_citations > 0 ? `; ${s.invalid_citations} broken citation(s)` : "") +
              (s.tests_without_validated_evidence > 0 ? `; ${s.tests_without_validated_evidence} with no resolvable evidence` : "") +
              "."
          );
          out("\nWrite each test to its path and run it (your repo's test command, or the suggestion above).");
          out("In Cursor/Claude Code/Codex the agent does this for you — OrangePro only generates the code.");
        }
        if (res.missing_evidence.length) {
          out("\nMissing evidence (too thin to generate a specific test):");
          for (const m of res.missing_evidence) out(`  - ${m.title}: needs ${m.needed.join("; ")}`);
        }
        for (const w of res.warnings) out(`  warning: ${w}`);
        if (modelUsageLine(res.model_usage)) out(`\n${modelUsageLine(res.model_usage)}`);
        if (res.model_provider !== "none") out("One suite was made. Add --compare to see graph-grounded vs. prompt-only.");
      }
      return 0;
    }

    case "explain": {
      const id = positionals[0];
      if (!id) {
        err("explain requires a generated_test_id");
        return 2;
      }
      const res = opExplain(cwd, id);
      if (json) printJson(res);
      else {
        out(`Test: ${res.title}  (${res.generated_test_id})`);
        out(`Behavior tested: ${res.behavior_tested}`);
        out("Grounded by:");
        for (const g of res.grounded_by) out(`  - [${g.evidence_strength}] ${g.kind} ${g.title}${g.source_ref ? `  (${g.source_ref})` : ""}`);
        out(`Source refs: ${res.source_refs.join(", ") || "—"}`);
        out(`Weak/candidate evidence used: ${res.weak_evidence_used ? "yes" : "no"}`);
        if (res.weak_relationships.length) {
          out("Weak relationships:");
          for (const w of res.weak_relationships) out(`  - ${w.from} -[${w.relation}]-> ${w.to}  (${w.reason}, conf ${w.confidence})`);
        }
        out(`Stale: ${res.stale}`);
      }
      return 0;
    }

    case "export": {
      // Only `--format graph-html` is explorer-only; boolean `--graph-html`
      // falls through to a full pack export (+ Markdown + explorer).
      const r = runExportCli(cwd, {
        format: typeof flags.format === "string" ? flags.format : undefined,
        out: typeof flags.out === "string" ? flags.out : undefined,
        include_generated_bodies: asBool(flags["include-generated-bodies"], false),
        graph_html: asBool(flags["graph-html"], false)
      });
      if (r.mode === "graph_html") {
        if (json) printJson({ graph_html_path: r.graph_html_path });
        else {
          out(`Evidence graph explorer: ${r.graph_html_path}`);
          out(`Open with: open ${r.graph_html_path}`);
        }
        return 0;
      }
      if (json) printJson(r);
      else {
        out(`Evidence pack:    ${r.pack_path}`);
        out(`Markdown summary: ${r.summary_path}`);
        out(`Schema valid:     ${r.valid}`);
        if (r.graph_html_path) out(`Graph explorer:   ${r.graph_html_path}`);
        for (const e of r.errors ?? []) out(`  schema error: ${e}`);
      }
      return 0;
    }

    case "jobs": {
      const id = positionals[0];
      if (id) {
        const rec = readJobRecord(cwd, id);
        if (!rec) {
          const m = `No background job '${id}' found under .orangepro/jobs.`;
          if (json) printJson({ error: m });
          else err(m);
          return 2;
        }
        const shown = jobDisplayStatus(rec);
        if (json) printJson({ ...rec, stale: shown === "stale" });
        else {
          out(`Job ${rec.id}: ${shown}${shown === "stale" ? " (process gone — never finished)" : ""}`);
          out(`  command: ${rec.command}`);
          out(`  created: ${rec.created_at}${rec.finished_at ? `   finished: ${rec.finished_at}` : ""}`);
          if (rec.outputs?.tests_path) out(`  tests:   ${rec.outputs.tests_path}`);
          if (rec.outputs?.report_path) out(`  report:  ${rec.outputs.report_path}`);
          if (rec.outputs?.result_path) out(`  result:  ${rec.outputs.result_path}   ← generated tests + run hints`);
          if (rec.error) out(`  error:   ${rec.error}`);
          if (existsSync(rec.log_path)) {
            const tail = readFileSync(rec.log_path, "utf8").trimEnd().split("\n").filter(Boolean).slice(-10);
            if (tail.length) {
              out("  log (tail):");
              for (const l of tail) out(`    ${l}`);
            }
          }
        }
        return 0;
      }
      const jobs = listJobs(cwd);
      if (json) printJson({ jobs: jobs.map((j) => ({ ...j, stale: jobDisplayStatus(j) === "stale" })) });
      else if (!jobs.length) out("No background jobs yet. Start one with: opro generate --background");
      else for (const j of jobs) { const o = j.outputs?.tests_path || j.outputs?.result_path; out(`  ${jobDisplayStatus(j).padEnd(8)} ${j.id}  ${j.created_at}${o ? `  → ${o}` : ""}`); }
      return 0;
    }

    case "agent": {
      const cliPath = resolve(process.argv[1] ?? "dist/local/cli.js");
      const pack = buildAgentWorkflowPack(cliPath, normalizeAgentClient(flags.client));
      if (json) printJson(pack);
      else out(renderAgentWorkflowPack(pack));
      return 0;
    }

    case "mcp": {
      await startLocalMcpServer();
      return 0;
    }

    case "feedback": {
      const action = positionals[0] ?? "status";
      if (action === "on" || action === "off") {
        if (!setInvitations(action)) {
          err(`opro: could not write ${feedbackPrefsPath()}`);
          return 1;
        }
      } else if (action !== "status") {
        err(`Unknown feedback action: ${action} (use on, off or status)`);
        return 2;
      }
      const prefs = readFeedbackPrefs();
      const url = feedbackUrl({ entry: "result", context: { toolVersion: ORANGEPRO_VERSION } });
      const status = {
        feedback_url: url,
        invitations: prefs.invitations ?? "on",
        cooldown_days: invitationCooldownDays(prefs),
        last_invited_at: prefs.last_invited_at ?? null,
        preferences_file: feedbackPrefsPath()
      };
      if (json) printJson(status);
      else {
        out(url ? `Give feedback: ${url}` : "Feedback links are turned off (ORANGEPRO_FEEDBACK_URL=off).");
        out(`"Did this help?" invitation in reports: ${status.invitations}${status.invitations === "on" ? ` (at most once every ${status.cooldown_days} days)` : ""}`);
        out("Nothing is sent from your machine. The form sends only what you review and submit.");
      }
      return 0;
    }

    default:
      err(`Unknown command: ${command}\n`);
      out(HELP);
      return 2;
  }
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

/** Interactive y/N confirmation for a mutating action (TTY only; caller gates on isTTY). */
async function confirmTTY(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = (await rl.question(question)).trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } finally {
    rl.close();
  }
}

/** readline-backed interactive provider/model picker (shared by `setup` and `generate`). */
async function pickProviderInteractively(): Promise<ProviderSelection | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const choose: Chooser = async (title, options) => {
    out(title);
    options.forEach((o, i) => out(`  ${i + 1}) ${o}`));
    const ans = (await rl.question("Choice (number, or blank to cancel): ")).trim();
    const n = Number.parseInt(ans, 10);
    return Number.isInteger(n) && n >= 1 && n <= options.length ? n - 1 : -1;
  };
  const ask: Asker = (q) => rl.question(q);
  try {
    return await selectProviderAndModel(process.env, choose, ask);
  } finally {
    rl.close();
  }
}

/**
 * Spawn a detached child that runs the (long) A/B generation, returning a job
 * handle immediately. The child re-execs this CLI with `--__run-detached` and the
 * already-resolved generation flags. Only safe, non-secret params are recorded;
 * model keys come from the inherited env, never persisted.
 */
function launchBackgroundGenerate(
  cwd: string,
  genOpts: { target_ids?: string[]; framework?: string; limit?: number; provider?: string; model?: string; prompt_version?: "v2" | "v5" },
  opts: { single?: boolean; raw?: boolean } = {}
): { job_id: string; log_path: string; status_path: string } {
  const id = newJobId();
  const childArgs: string[] = ["generate", "--__run-detached", "--job-id", id];
  const args: Record<string, string | number | boolean> = {};
  if (genOpts.provider) { childArgs.push("--provider", genOpts.provider); args.provider = genOpts.provider; }
  if (genOpts.model) { childArgs.push("--model", genOpts.model); args.model = genOpts.model; }
  if (genOpts.framework) { childArgs.push("--framework", genOpts.framework); args.framework = genOpts.framework; }
  if (genOpts.limit) { childArgs.push("--limit", String(genOpts.limit)); args.limit = genOpts.limit; }
  if (genOpts.prompt_version && genOpts.prompt_version !== "v2") { childArgs.push("--prompt-version", genOpts.prompt_version); args.prompt_version = genOpts.prompt_version; }
  if (genOpts.target_ids?.length) { childArgs.push("--target", genOpts.target_ids.join(",")); args.targets = genOpts.target_ids.length; }
  if (opts.single) { childArgs.push("--single"); args.single = true; if (opts.raw) { childArgs.push("--raw"); args.raw = true; } }
  const rec: JobRecord = {
    id,
    status: "queued",
    command: "generate",
    created_at: new Date().toISOString(),
    cwd,
    args,
    log_path: jobLogPath(cwd, id)
  };
  writeJobRecord(cwd, rec);
  const child = spawn(process.execPath, [process.argv[1], ...childArgs], { cwd, detached: true, stdio: "ignore", env: process.env });
  // A spawn-level failure must not crash the launcher (it has already returned a
  // job handle) — surface it on the record instead of an uncaught error event.
  child.on("error", (e) => {
    updateJobRecord(cwd, id, { status: "failed", error: e instanceof Error ? e.message : String(e) });
  });
  child.unref();
  return { job_id: id, log_path: jobLogPath(cwd, id), status_path: jobJsonPath(cwd, id) };
}

/** Whether a recorded pid is still alive (best-effort; unknown pid => assume alive). */
function pidAlive(pid?: number): boolean {
  if (!pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists but not signalable by us
  }
}

/** Display status, reconciling a 'running' record whose process is gone to 'stale'. */
function jobDisplayStatus(rec: JobRecord): string {
  return rec.status === "running" && rec.pid && !pidAlive(rec.pid) ? "stale" : rec.status;
}

function printNoAnchorsHelp(): void {
  out("The local graph has no testable behaviors yet. Add one of:");
  out("  - a requirements template:  opro analyze <repo> --paths requirements-template.csv");
  out("  - or analyze a repo that has tests (behaviors are inferred from test names).");
  out("Then re-run: opro generate");
}

function printComparison(cmp: GenerateComparison): void {
  if (cmp.model_provider === "none") {
    out("No comparison: no model provider configured (see guidance below).");
    for (const w of cmp.warnings) out(`  warning: ${w}`);
    return;
  }
  // Nothing to compare: a real model was configured but the graph had no behavior
  // anchors to target, so both arms are empty. Show actionable guidance instead of
  // an all-zero table that reads as a failure.
  if (cmp.baseline.generated_tests.length === 0 && cmp.grounded.generated_tests.length === 0) {
    out(`No comparison: ${cmp.model_provider}/${cmp.model_name} had no behavior anchors to target.`);
    printNoAnchorsHelp();
    for (const w of cmp.warnings) out(`  warning: ${w}`);
    return;
  }
  const s = cmp.scores;
  const mx = cmp.matrix;
  out(`Comparison via ${cmp.model_provider}/${cmp.model_name} — prompt-only baseline vs Local KG`);
  out(`shared system prompt: ${cmp.system_prompt_source} · scored by: ${cmp.scoring_method}`);
  if (cmp.rationale) out(`judge: ${cmp.rationale}`);
  out("");
  const row = (label: string, a: number, b: number): void =>
    out(`  | ${label.padEnd(20)} | ${String(a).padStart(11)} | ${String(b).padStart(8)} |`);
  out(`  | ${"score (0-100)".padEnd(20)} | prompt-only | Local KG |`);
  out(`  | ${"-".repeat(20)} | ----------: | -------: |`);
  row("Completeness", s.baseline.completeness, s.grounded.completeness);
  row("Context awareness", s.baseline.context_awareness, s.grounded.context_awareness);
  row("Accuracy", s.baseline.accuracy, s.grounded.accuracy);
  row("Domain specificity", s.baseline.domain_specificity, s.grounded.domain_specificity);
  out("");
  const mrow = (label: string, a: number | string, b: number | string): void =>
    out(`  | ${label.padEnd(26)} | ${String(a).padStart(11)} | ${String(b).padStart(8)} |`);
  out(`  | ${"comparison matrix".padEnd(26)} | prompt-only | Local KG |`);
  out(`  | ${"-".repeat(26)} | ----------: | -------: |`);
  mrow("Tests", mx.baseline.tests, mx.grounded.tests);
  mrow("Concrete assertions (avg)", mx.baseline.concrete_assertions_avg, mx.grounded.concrete_assertions_avg);
  mrow("Traceability (source refs)", mx.baseline.traceability_refs, mx.grounded.traceability_refs);
  mrow("Weak evidence disclosed", mx.baseline.weak_evidence_disclosed, mx.grounded.weak_evidence_disclosed);
  mrow("Smoke-only", mx.baseline.smoke_only, mx.grounded.smoke_only);
  out("");
  out("── prompt-only (baseline) ──");
  for (const t of cmp.baseline.generated_tests) {
    out(`\n● ${t.title}  [${t.test_type}/${t.framework_hint}]`);
    out(indent(t.body));
  }
  out("\n── Local KG (graph-grounded) ──");
  for (const t of cmp.grounded.generated_tests) {
    out(`\n● ${t.title}  [${t.test_type}/${t.framework_hint}]${t.bucket ? `  {${t.bucket}}` : ""}`);
    out(`  grounded by: ${t.grounding.entity_ids.join(", ") || "—"}`);
    out(`  source refs: ${t.grounding.source_refs.join(", ") || "—"}`);
    out(indent(t.body));
  }
  // Agent run hints for the Local KG (keep-these) arm. Empty for spec-mode (the
  // real-provider JSON/XML eval artifact), so this only shows for runnable code.
  if (cmp.grounded.run_hints.length) {
    out("\nWrite & run the Local KG tests (the agent does this for you):");
    for (const h of cmp.grounded.run_hints) {
      out(`  write to: ${h.suggested_path}`);
      out(`  run:      ${h.run_command}`);
    }
    out("In Cursor/Claude Code/Codex the agent writes each file, runs it, and reports pass/fail — OrangePro only generates the code.");
  } else if (cmp.grounded.generated_tests.length) {
    out("\nThese Local KG test cases are specs (an eval artifact), not runnable code.");
    out("Convert them, or run `opro generate` for runnable framework code with per-test write/run hints.");
  }
  for (const w of cmp.warnings) out(`  warning: ${w}`);
}

main()
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // JSON consumers get a structured error envelope on stdout; humans get stderr.
    if (process.argv.includes("--json")) out(JSON.stringify({ error: message }, null, 2));
    else {
      err(`opro: ${message}`);
      // A link only: nothing is opened or sent.
      const blocked = feedbackUrl({ entry: "blocked", context: { toolVersion: ORANGEPRO_VERSION, runOutcome: "failed" } });
      if (blocked) err(`If this blocked you, tell us what stopped you: ${blocked}`);
    }
    process.exitCode = 1;
  });
