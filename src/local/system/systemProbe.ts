import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { newRunId, recordBytes, sha256Hex, writeFileAtomic, writeRunManifest } from "../contracts/io.js";
import { FAULT_OPERATORS, parseFaultSpec, planEdit, planFault, type FaultPlan } from "../contracts/faultRecord.js";
import { imageModeLabel, insideRepository, readSystemProfile, splitRepositoryPath, SystemProfileRefusal, type SystemProfile } from "../contracts/systemProfile.js";
import { describeTarget, type TargetDescription } from "../contracts/targetRecord.js";
import { ORANGEPRO_VERSION } from "../version.js";
import { readJunit, type SystemTest } from "./junit.js";
import { lockfileProblems, unpinnedBases } from "./lockfiles.js";
import { entryOffset, markedBytes, MARK_LOADED, MARK_RAN, SYSTEM_MARK_ENV, type MarkResult } from "./marker.js";
import { describePythonSystemTarget, isPythonPath, planPythonEdit, pythonEntry, pythonMarkedBytes } from "./pythonTarget.js";
import { DEFAULT_STORE_VOLUME, outerReadbackProblems, RUN_FOLDER_MARK, RUN_MOUNT, type ExecResult, type OuterNetwork, type OuterRequest, type SystemHost } from "./outer.js";
import { crossRepoLinks, type CrossRepoLinks } from "./crossRepoLinks.js";
import { renderSystemProbe } from "./report.js";
import { classifySystemFault, type SystemRunObservation, type SystemVerdict } from "./verdict.js";

// One system-level proof run: one fault in one function of one service, the whole system
// deployed inside the outer container, the system's own tests run against it. The original is
// deployed and tested twice, then the fault once; `classifySystemFault` reads the three.
//
// Everything that runs a repository's code runs inside the outer container (./outer.ts). The
// host copies inputs into the run folder, starts the outer container, and asks the inner
// daemon to do each step. The network is on only in a separate fetch phase, and only when
// `allow_pull` is given: a plain run never pulls anything.

export const SYSTEM_RUN_VERSION = "orangepro.system_run.v1" as const;
export const SYSTEM_RUNS_DIR = "system-runs";
const MARK_DIR = "/opro-mark";
const TARGET_TAG = "opro-system-target";
const LOG_CAP = 2 * 1024 * 1024;

export const SYSTEM_PROBE_REFUSALS = [
  "invalid_profile",
  "invalid_repository",
  "invalid_target",
  "invalid_fault",
  "unpinned_build",
  "outer_image_missing",
  "outer_refused",
  "isolation_failed",
  "leftover_from_earlier_run",
  "images_missing",
  "image_not_tied",
  "unknown_service",
  "missing_mount_source"
] as const;
export type SystemProbeRefusalCode = (typeof SYSTEM_PROBE_REFUSALS)[number];

export class SystemProbeRefusal extends Error {
  constructor(
    readonly code: SystemProbeRefusalCode,
    message: string
  ) {
    super(message);
    this.name = "SystemProbeRefusal";
  }
}

export interface SystemProbeOptions {
  profile: Uint8Array;
  /** Repository id → host path of its checkout. */
  repositories: Record<string, string>;
  /** Repo-relative path of the target's file, in the target repository. */
  file: string;
  function: string;
  /** `<operator>@<byte offset>`. */
  fault?: string;
  /** A small edit inside the function: the text there and the text written; `start` when the text is there more than once. */
  fault_edit?: { original_text: string; replacement_text: string; start?: number };
  /** Test files to run; omitted, the tests service's own selection. */
  tests?: string[];
  /** The expected behavior the fault breaks, in words, as approved. */
  expected_behavior?: string;
  /** A person or the host agent picked the target, the fault or the expected behavior. */
  assisted?: boolean;
  /** Without it, nothing is pulled or built with a network: missing images are a refusal. */
  allow_pull?: boolean;
  /** Remove containers, networks and volumes an earlier run left in the inner daemon (never images). */
  remove_leftovers?: boolean;
  store_volume?: string;
}

export interface SystemProbeDeps {
  host: SystemHost;
  now?: () => number;
  sleep?: (ms: number) => void;
  runId?: () => string;
}

/** Help a deploy was given before its tests, the same in every run: a starved service's files read once, then at most one restart; the start itself asked again, at most twice. */
export interface DeployAid {
  service: string;
  action: "files_read_once" | "restarted_once" | "start_retried";
  after_seconds: number;
}

interface StageRecord {
  n: number;
  name: string;
  argv: string[];
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  log: string;
}

export interface SystemRunRecord {
  version: typeof SYSTEM_RUN_VERSION;
  run_id: string;
  tool_version: string;
  profile: { name: string; sha256: string };
  repositories: Record<string, { commit: string }>;
  target: { service: string; repository: string; file: string; function: string; function_sha256: string; lines: { start: number; end: number } };
  fault: { operator: string; lines: { start: number; end: number }; bytes: { start: number; end: number }; original_text: string; replacement_text: string; original_file_sha256: string; faulted_file_sha256: string };
  assisted: boolean;
  expected_behavior: string | null;
  image: { mode: SystemProfile["target"]["image_mode"]; label: string; original_id: string | null; fault_id: string | null; lockfiles: Array<{ path: string; sha256: string }> };
  network: { fetch_phase: boolean; pulled: string[]; run_phase: OuterNetwork; off_from_first_container_to_last_test: boolean };
  isolation: { outer_argv: string[]; readback_problems: string[]; inside_outer: Record<string, unknown>; nested: Record<string, unknown> | "not_run" };
  ties: Array<{ service: string; repository: string; repository_path: string; image_path: string; files: number }>;
  selected_test_files: string[] | null;
  runs: Record<string, SystemRunObservation & { project: string; seconds: number; leftovers: string[]; deploy_aids: DeployAid[] }>;
  stages: StageRecord[];
  seconds: number;
  limits: string[];
}

export interface SystemProbeResult {
  run_id: string;
  run_dir: string;
  record: SystemRunRecord;
  verdict: SystemVerdict;
  links: CrossRepoLinks;
  lines: string[];
}

/** The limits every verdict of this kind carries. */
export const SYSTEM_LIMITS: readonly string[] = [
  "The claim is about the named system tests on one pinned revision, not about the system being safe.",
  "Test results come from the test container's own reporter, without the signed channel the single-repository chain uses: tests written to lie could forge them.",
  "The outer container is privileged (it runs its own Docker daemon); what limits it is that it mounts only the run folder and has no network while the system or its tests run."
];

function git(cwd: string, args: string[], input?: Buffer): { status: number | null; stdout: Buffer } {
  const child = spawnSync("git", ["-C", cwd, ...args], { input, maxBuffer: 1024 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
  return { status: child.status, stdout: child.stdout ?? Buffer.alloc(0) };
}

/** Copies one commit's files into `dest`: what git has, nothing from the working folder. */
function exportCommit(repo: string, commit: string, dest: string): boolean {
  const archive = git(repo, ["archive", "--format=tar", commit]);
  if (archive.status !== 0) return false;
  mkdirSync(dest, { recursive: true });
  return spawnSync("tar", ["-x", "-C", dest], { input: archive.stdout, maxBuffer: 16 * 1024 * 1024 }).status === 0;
}

function filesUnder(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const abs = join(dir, entry);
    const stat = lstatSync(abs);
    if (stat.isDirectory()) out.push(...filesUnder(abs, base));
    else if (stat.isFile()) out.push(abs.slice(base.length + 1).split("\\").join("/"));
  }
  return out;
}

/** `docker compose ps --format json`: one object per line, or one array, by compose version. */
export function parseComposePs(stdout: string): Array<{ Service: string; State: string; Health: string; ExitCode: number }> {
  const text = stdout.trim();
  if (text === "") return [];
  let rows: unknown[];
  try {
    rows = text.startsWith("[") ? (JSON.parse(text) as unknown[]) : text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as unknown);
  } catch {
    return [];
  }
  return rows.map((row) => {
    const r = row as Record<string, unknown>;
    return { Service: String(r.Service ?? ""), State: String(r.State ?? ""), Health: String(r.Health ?? ""), ExitCode: Number(r.ExitCode ?? 0) };
  });
}

/** Every container is running (healthy where it has a health check) or ended cleanly. */
export function systemReady(rows: ReturnType<typeof parseComposePs>, mustRun: string[]): boolean {
  if (rows.length === 0) return false;
  const fine = rows.every((row) => (row.State === "running" && (row.Health === "" || row.Health === "healthy")) || (row.State === "exited" && row.ExitCode === 0));
  return fine && mustRun.every((service) => rows.some((row) => row.Service === service && row.State === "running"));
}

/** The services `up` starts: the ones named and everything they depend on. */
export function startedServices(config: unknown, named: string[] | undefined): string[] | null {
  const services = (config as { services?: Record<string, { depends_on?: Record<string, unknown> | string[] }> } | null)?.services;
  if (!services || typeof services !== "object") return null;
  if (!named) return Object.keys(services).sort();
  const seen = new Set<string>();
  const visit = (service: string): void => {
    if (seen.has(service)) return;
    seen.add(service);
    const deps = services[service]?.depends_on;
    for (const dep of Array.isArray(deps) ? deps : Object.keys(deps ?? {})) visit(dep);
  };
  for (const service of named) visit(service);
  return [...seen].sort();
}

/** The override compose file of one run: images by digest, the marker folder, the results folder, and the profile's variables. */
export function overrideFor(profile: SystemProfile, started: string[], run: string, targetImage: string): Record<string, unknown> {
  const services: Record<string, Record<string, unknown>> = {};
  for (const service of new Set([...started, profile.tests.service])) services[service] = { image: profile.images[service], pull_policy: "never" };
  services[profile.target.service] = {
    image: targetImage,
    pull_policy: "never",
    environment: { [SYSTEM_MARK_ENV]: MARK_DIR },
    volumes: [`${RUN_MOUNT}/runs/${run}/mark:${MARK_DIR}`]
  };
  services[profile.tests.service] = { ...services[profile.tests.service], volumes: [`${RUN_MOUNT}/runs/${run}/tests:${profile.tests.results.dir}`] };
  for (const [service, vars] of Object.entries(profile.deploy.environment ?? {})) {
    if (!services[service]) continue;
    services[service] = { ...services[service], environment: { ...((services[service]!.environment as Record<string, string> | undefined) ?? {}), ...vars } };
  }
  return { services };
}

const PROBE_SOURCE = [
  'const fs=require("node:fs"),net=require("node:net");',
  'const out={users_visible:fs.existsSync("/Users"),run_mount_visible:fs.existsSync("/opro-run"),docker_socket_visible:fs.existsSync("/var/run/docker.sock"),env_names:Object.keys(process.env).sort()};',
  'const s=net.connect({host:"1.1.1.1",port:443,timeout:3000});',
  'const done=(r)=>{out.network_reachable=r;s.destroy();process.stdout.write("OPRO-PROBE "+JSON.stringify(out)+"\\n")};',
  's.on("connect",()=>done(true));s.on("timeout",()=>done(false));s.on("error",()=>done(false));'
].join("");

const SENTINEL_PREFIX = "OPRO_SENTINEL_";

export function opSystemProbe(root: string, opts: SystemProbeOptions, deps: SystemProbeDeps): SystemProbeResult {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const host = deps.host;
  const started = now();
  const refuse = (code: SystemProbeRefusalCode, message: string): never => {
    throw new SystemProbeRefusal(code, message);
  };

  // 1. The profile and the repositories.
  let profile: SystemProfile;
  try {
    profile = readSystemProfile(opts.profile);
  } catch (error) {
    if (error instanceof SystemProfileRefusal) return refuse("invalid_profile", error.message);
    throw error;
  }
  const needed = new Set<string>([profile.deploy.repository, profile.target.repository, profile.tests.repository, ...profile.ties.map((tie) => tie.repository), ...(profile.target.build?.context.map((entry) => entry.repository) ?? [])]);
  // A repository the profile lists and the run does not need may be given too: it is read for static links only.
  for (const id of Object.keys(opts.repositories)) {
    if (!Object.prototype.hasOwnProperty.call(profile.repositories, id)) refuse("invalid_repository", `${id} is not one of the profile's repositories.`);
    needed.add(id);
  }
  const repoRoots: Record<string, string> = {};
  for (const id of needed) {
    const given = opts.repositories[id];
    if (!given) refuse("invalid_repository", `the profile's repository ${id} was not given (--repo ${id}=<checkout>).`);
    let real: string;
    try {
      real = realpathSync(resolve(root, given!));
    } catch {
      return refuse("invalid_repository", `${id}: ${given} does not exist.`);
    }
    const head = git(real, ["rev-parse", "HEAD"]);
    const commit = profile.repositories[id]!.commit;
    if (head.status !== 0) refuse("invalid_repository", `${id}: ${given} is not a git checkout.`);
    if (head.stdout.toString("utf8").trim() !== commit) refuse("invalid_repository", `${id}: the checkout is at ${head.stdout.toString("utf8").trim().slice(0, 12)}, the profile names ${commit.slice(0, 12)}.`);
    repoRoots[id] = real;
  }
  if (!insideRepository(opts.file)) refuse("invalid_target", `--file ${opts.file} is not a path inside the target repository.`);
  if ((opts.fault ? 1 : 0) + (opts.fault_edit ? 1 : 0) !== 1) refuse("invalid_fault", "give one fault: --fault <operator>@<byte> or --fault-edit <file.json>.");

  // 2. The run folder: made new, marked, and the only thing ever mounted.
  const runId = (deps.runId ?? newRunId)();
  const runsDir = join(realpathSync(root), ".orangepro", SYSTEM_RUNS_DIR);
  mkdirSync(runsDir, { recursive: true });
  const runDir = join(runsDir, runId);
  if (existsSync(runDir)) throw new Error(`${runDir} already exists.`);
  mkdirSync(runDir);
  let finished = false;
  let outer: string | null = null;
  const sentinel = `${SENTINEL_PREFIX}${runId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
  try {
    writeFileSync(join(runDir, RUN_FOLDER_MARK), "");
    writeFileAtomic(join(runDir, "inputs", "profile.json"), Buffer.from(opts.profile));
    for (const id of needed) {
      if (!exportCommit(repoRoots[id]!, profile.repositories[id]!.commit, join(runDir, "inputs", "repos", id))) refuse("invalid_repository", `${id}: its commit could not be copied into the run folder.`);
    }
    const repoCopy = (id: string, path = "."): string => join(runDir, "inputs", "repos", id, path);
    for (const file of [...profile.deploy.compose_files, ...(profile.deploy.env_file ? [profile.deploy.env_file] : [])]) {
      if (!existsSync(repoCopy(profile.deploy.repository, file))) refuse("invalid_profile", `system profile: ${file} is not in the ${profile.deploy.repository} repository at its commit.`);
    }

    // 3. The target function, the fault, and the two marked copies of its file.
    const targetPath = repoCopy(profile.target.repository, opts.file);
    if (!existsSync(targetPath) || !lstatSync(targetPath).isFile()) refuse("invalid_target", `${opts.file} is not a file of the ${profile.target.repository} repository at its commit.`);
    const original = readFileSync(targetPath);
    // A Python file is read with the Python grammar; everything after this block is the same for both.
    const python = isPythonPath(opts.file);
    const described = python ? describePythonSystemTarget(original, opts.function) : describeTarget(original, opts.function);
    if (!described.ok) refuse("invalid_target", `${opts.function} in ${opts.file}: ${(described as { refused: string }).refused}.`);
    const target: TargetDescription = (described as { ok: true; target: TargetDescription }).target;
    if (!target.body) refuse("invalid_target", `${opts.function} has no block body: a fault and a marker need one.`);
    let planned: ReturnType<typeof planEdit>;
    if (opts.fault && python) {
      return refuse("invalid_fault", "the built-in operators are for JavaScript and TypeScript; for a Python file give the exact edit with --fault-edit <file.json>.");
    } else if (opts.fault) {
      const spec = parseFaultSpec(opts.fault);
      if (!spec) return refuse("invalid_fault", `--fault ${opts.fault} is not <operator>@<byte offset> with one of: ${Object.keys(FAULT_OPERATORS).join(", ")}.`);
      planned = planFault(original, target, opts.file, spec.operator, spec.offset);
    } else {
      const edit = opts.fault_edit!;
      if (typeof edit.original_text !== "string" || edit.original_text === "" || typeof edit.replacement_text !== "string") return refuse("invalid_fault", "the fault edit needs original_text (not empty) and replacement_text.");
      const body = target.body!.bytes;
      let start = edit.start;
      if (start === undefined) {
        const needle = Buffer.from(edit.original_text, "utf8");
        const first = original.indexOf(needle, body.start);
        const second = first < 0 ? -1 : original.indexOf(needle, first + 1);
        if (first < 0 || first + needle.length > body.end) return refuse("invalid_fault", `the text ${JSON.stringify(edit.original_text)} is not inside ${opts.function}.`);
        if (second >= 0 && second + needle.length <= body.end) return refuse("invalid_fault", `the text ${JSON.stringify(edit.original_text)} is in ${opts.function} more than once; give its byte offset as "start".`);
        start = first;
      }
      const exact = { start, end: start + Buffer.byteLength(edit.original_text, "utf8"), original_text: edit.original_text, replacement_text: edit.replacement_text };
      planned = python ? planPythonEdit(original, target, opts.file, exact) : planEdit(original, target, opts.file, exact);
    }
    if (!planned.ok) return refuse("invalid_fault", `${planned.refused}: ${planned.message}`);
    const plan: FaultPlan = planned.plan;
    if (!plan.parses) refuse("invalid_fault", "the faulted file does not parse: not a valid fault.");
    let markedOriginal: MarkResult;
    let markedFault: MarkResult;
    if (python) {
      const entry = pythonEntry(original, target);
      if (entry === null) return refuse("invalid_target", `no place for the run marker was found at the top of ${opts.function}.`);
      if (plan.site.bytes.start < entry.offset) refuse("invalid_fault", "the fault lies before the function's first statement.");
      // The marker goes before the function's first statement. A fault that changes which statement that is
      // (one that turns it into a documentation string) would make the two marked copies differ in more than the fault.
      const delta = plan.mutated.length - original.length;
      const entryWithFault = pythonEntry(plan.mutated, { body: { ...target.body!, bytes: { start: target.body!.bytes.start, end: target.body!.bytes.end + delta } } });
      if (!entryWithFault || entryWithFault.offset !== entry.offset) return refuse("invalid_fault", "the fault changes what the function's first statement is, so the run marker cannot sit in the same place in both copies.");
      markedOriginal = pythonMarkedBytes(original, entry);
      markedFault = pythonMarkedBytes(plan.mutated, entry);
    } else {
      const entry = entryOffset(opts.file, original, target);
      if (entry === null) return refuse("invalid_target", `no place for the run marker was found at the top of ${opts.function}.`);
      if (plan.site.bytes.start < entry) refuse("invalid_fault", "the fault lies before the function's first statement.");
      markedOriginal = markedBytes(opts.file, original, entry);
      markedFault = markedBytes(opts.file, plan.mutated, entry);
    }
    if (!markedOriginal.ok || !markedFault.ok) return refuse("invalid_target", `the run marker could not be added: ${(markedOriginal.ok ? (markedFault as { reason: string }) : markedOriginal).reason}`);
    const variants = { original: markedOriginal.bytes, fault: markedFault.bytes } as const;
    for (const [variant, bytes] of Object.entries(variants)) writeFileAtomic(join(runDir, "inputs", "target", variant, opts.file), bytes);
    writeFileAtomic(join(runDir, "diagnostic-fault.patch"), plan.diff);

    // 4. A build from the repository: only pinned lockfiles and pinned base images.
    const lockfiles: Array<{ path: string; sha256: string }> = [];
    if (profile.target.image_mode === "built_from_repository") {
      const build = profile.target.build!;
      const problems: string[] = [];
      for (const entryPath of build.lockfiles) {
        const at = splitRepositoryPath(entryPath)!;
        const file = repoCopy(at.repository, at.path);
        const bytes = existsSync(file) ? readFileSync(file) : null;
        problems.push(...lockfileProblems(entryPath, bytes));
        if (bytes) lockfiles.push({ path: entryPath, sha256: sha256Hex(bytes) });
      }
      const dockerfileAt = splitRepositoryPath(build.dockerfile)!;
      const dockerfile = repoCopy(dockerfileAt.repository, dockerfileAt.path);
      if (!existsSync(dockerfile)) problems.push(`${build.dockerfile} is missing.`);
      else {
        const text = readFileSync(dockerfile, "utf8");
        for (const base of unpinnedBases(text)) problems.push(`${build.dockerfile} starts from ${base}, which is not pinned by digest.`);
        if (build.lockfiles.length === 0 && /\b(npm|pnpm|yarn|pip|pip3|uv|poetry|bundle|composer|cargo|go|dotnet|gradle|mvn|mix)\s+(ci|install|clean-install|add|sync|restore|build|mod|get|deps\.get)\b/.test(text)) problems.push(`${build.dockerfile} installs dependencies, and the profile names no lockfile.`);
      }
      if (problems.length > 0) refuse("unpinned_build", `the build is refused before it starts: ${problems.join(" ")}`);
      for (const [variant, bytes] of Object.entries(variants)) {
        const ctx = join(runDir, "build", variant);
        let placed = false;
        for (const c of build.context) {
          cpSync(repoCopy(c.repository, c.from), join(ctx, c.to), { recursive: true });
          const inside = c.repository === profile.target.repository && (c.from === "." || opts.file === c.from || opts.file.startsWith(`${c.from}/`));
          if (inside) {
            writeFileAtomic(join(ctx, c.to, c.from === "." ? opts.file : opts.file.slice(c.from.length).replace(/^\//, "")), bytes);
            placed = true;
          }
        }
        if (!placed) refuse("invalid_profile", `system profile: target.build.context copies no folder that holds ${opts.file}.`);
        cpSync(dockerfile, join(runDir, "build", `${variant}.Dockerfile`));
      }
    }

    // 5. The outer container, and everything inside it.
    const stages: StageRecord[] = [];
    const stageDeadline = profile.limits.stage_deadline_seconds * 1000;
    const sessionEnd = started + profile.limits.session_deadline_seconds * 1000;
    const remaining = (wanted = stageDeadline): number => Math.max(1000, Math.min(wanted, sessionEnd - now()));
    const stage = (name: string, argv: string[], deadlineMs = stageDeadline): ExecResult => {
      const n = stages.length + 1;
      const result = host.exec(outer!, argv, remaining(deadlineMs));
      const log = `stages/${String(n).padStart(3, "0")}-${name}.log`;
      const cut = (text: string): string => (text.length > LOG_CAP ? `${text.slice(0, LOG_CAP)}\n[cut at ${LOG_CAP} characters]\n` : text);
      writeFileAtomic(join(runDir, log), `$ ${argv.join(" ")}\n[exit ${result.exitCode ?? "none"}${result.timedOut ? ", timed out" : ""}, ${result.durationMs} ms]\n--- stdout\n${cut(result.stdout)}\n--- stderr\n${cut(result.stderr)}\n`);
      stages.push({ n, name, argv, exit_code: result.exitCode, timed_out: result.timedOut, duration_ms: result.durationMs, log });
      return result;
    };
    const inner = (name: string, args: string[], deadlineMs?: number): ExecResult => stage(name, ["docker", ...args], deadlineMs);
    const storeVolume = opts.store_volume ?? DEFAULT_STORE_VOLUME;
    const request = (network: OuterNetwork): OuterRequest => ({ image: profile.outer.image, platform: profile.outer.platform, memory: profile.outer.memory, cpus: profile.outer.cpus, command: profile.outer.command, runDir, storeVolume, network });

    const image = host.ensureOuterImage(profile.outer.image, profile.outer.platform, opts.allow_pull === true, stageDeadline);
    if (!image.present) refuse("outer_image_missing", image.detail ?? `${profile.outer.image} is not on this machine.`);

    let outerArgv: string[] = [];
    let readback: string[] = [];
    const startOuter = (network: OuterNetwork): void => {
      process.env[sentinel] = "1";
      const result = host.startOuter(request(network));
      outerArgv = result.argv;
      if (!result.ok) return refuse("outer_refused", "refused" in result ? `the outer container was not started: ${result.refused.join(" ")}` : `the outer container did not start: ${result.detail}`);
      outer = result.name;
      readback = outerReadbackProblems(host.inspectOuter(result.name), request(network));
      if (readback.length > 0) refuse("isolation_failed", `the outer container is not what was asked for, so nothing was deployed: ${readback.join(" ")}`);
      for (let attempt = 0; attempt < 60; attempt++) {
        if (host.exec(result.name, ["docker", "info", "--format", "{{.ServerVersion}}"], 15_000).exitCode === 0) return;
        sleep(1000);
      }
      refuse("outer_refused", "the Docker daemon inside the outer container did not come up within a minute.");
    };
    const stopOuter = (): void => {
      if (outer && !host.stopOuter(outer)) throw new Error(`the outer container ${outer} could not be confirmed gone; stop it by hand before another run.`);
      outer = null;
    };

    startOuter("none");
    const insideOuter = stage("isolation-outer", ["sh", "-c", 'echo "users=$( [ -e /Users ] && echo yes || echo no )"; echo "names=$(env | cut -d= -f1 | sort | tr "\\n" " ")"; if wget -q -T 3 -O /dev/null http://1.1.1.1/ 2>/dev/null; then echo network=reachable; else echo network=unreachable; fi'], 30_000);
    const outerFacts = Object.fromEntries(insideOuter.stdout.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]));
    const isolationProblems: string[] = [];
    if (insideOuter.exitCode !== 0) isolationProblems.push("the isolation check inside the outer container did not run.");
    if (outerFacts.users !== "no") isolationProblems.push("a host home folder is visible inside the outer container.");
    if (outerFacts.network !== "unreachable") isolationProblems.push("an outside address can be reached from the outer container while the network should be off.");
    if (String(outerFacts.names ?? "").split(" ").some((key) => key.startsWith(SENTINEL_PREFIX))) isolationProblems.push("a variable of the host's shell is visible inside the outer container.");
    if (isolationProblems.length > 0) refuse("isolation_failed", `nothing was deployed: ${isolationProblems.join(" ")}`);

    const list = (name: string, args: string[]): string[] => inner(name, args, 60_000).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    const leftoversNow = (): string[] => [...list("leftover-containers", ["ps", "-aq"]).map((id) => `container ${id}`), ...list("leftover-networks", ["network", "ls", "--filter", "type=custom", "-q"]).map((id) => `network ${id}`), ...list("leftover-volumes", ["volume", "ls", "-q"]).map((id) => `volume ${id}`)];
    let left = leftoversNow();
    if (left.length > 0 && opts.remove_leftovers) {
      stage("remove-leftovers", ["sh", "-c", "docker ps -aq | xargs -r docker rm -f; docker network prune -f; docker volume ls -q | xargs -r docker volume rm -f"], 120_000);
      left = leftoversNow();
    }
    if (left.length > 0) refuse("leftover_from_earlier_run", `an earlier run left ${left.length} thing(s) in the inner daemon (${left.slice(0, 5).join(", ")}); pass --remove-leftovers to remove them (images are kept).`);

    const has = (ref: string): boolean => inner("image-inspect", ["image", "inspect", "--format", "{{.Id}}", ref], 30_000).exitCode === 0;
    const wantedImages = [...new Set(Object.values(profile.images))];
    let missing = wantedImages.filter((ref) => !has(ref));
    const pulled: string[] = [];
    const tag = (variant: string): string => `${TARGET_TAG}:${runId.replace(/[^a-z0-9]/gi, "-").toLowerCase()}-${variant}`;
    const builtMode = profile.target.image_mode === "built_from_repository";
    let fetchPhase = false;
    if (missing.length > 0 || builtMode) {
      if (!opts.allow_pull) {
        refuse("images_missing", missing.length > 0 ? `${missing.length} image(s) are not in the inner daemon's store, and this run may not pull (pass --allow-pull): ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ", …" : ""}` : "a build from the repository installs dependencies with the network on, and this run may not (pass --allow-pull).");
      }
      // The fetch phase: network on, nothing deployed, no test run. Pulls by digest, and pinned builds.
      stopOuter();
      startOuter("bridge");
      fetchPhase = true;
      // A registry time-out is common on a large pull; each image gets three tries, and what was fetched is kept.
      for (const ref of missing) {
        for (let attempt = 1; attempt <= 3; attempt++) {
          if (inner(`pull-try-${attempt}`, ["pull", "--quiet", "--platform", profile.outer.platform, ref]).exitCode === 0) {
            pulled.push(ref);
            break;
          }
        }
      }
      if (builtMode) {
        for (const variant of ["original", "fault"]) {
          const built = inner(`build-${variant}`, ["build", "--file", `${RUN_MOUNT}/build/${variant}.Dockerfile`, "--tag", tag(variant), `${RUN_MOUNT}/build/${variant}`]);
          if (built.exitCode !== 0) throw new SystemProbeFailure(`the ${variant} image could not be built from the repository (see ${stages[stages.length - 1]!.log}).`);
        }
      }
      stopOuter();
      startOuter("none");
      missing = wantedImages.filter((ref) => !has(ref));
      if (missing.length > 0) refuse("images_missing", `after the fetch phase ${missing.length} image(s) are still missing: ${missing.slice(0, 4).join(", ")}.`);
    }

    // 6. Each repository folder the profile ties to an image is found in it, byte for byte.
    const tieRecords: SystemRunRecord["ties"] = [];
    const copyOut = (name: string, ref: string, imagePath: string, dest: string): boolean => {
      const holder = `opro-tie-${stages.length}`;
      if (inner(`${name}-create`, ["create", "--name", holder, ref], 120_000).exitCode !== 0) return false;
      mkdirSync(dirname(join(runDir, dest)), { recursive: true });
      const copied = inner(`${name}-copy`, ["cp", `${holder}:${imagePath}`, `${RUN_MOUNT}/${dest}`], 300_000).exitCode === 0;
      inner(`${name}-remove`, ["rm", "-f", holder], 60_000);
      return copied;
    };
    const autoTies = builtMode ? [] : [{ service: profile.target.service, repository: profile.target.repository, repository_path: opts.file, image_path: `${profile.target.source_root}/${opts.file}` }];
    for (const [i, tie] of [...autoTies, ...profile.ties].entries()) {
      const dest = `checks/tie-${i}`;
      const source = repoCopy(tie.repository, tie.repository_path);
      if (!existsSync(source)) refuse("image_not_tied", `${tie.repository}:${tie.repository_path} does not exist, so it cannot be tied to the ${tie.service} image.`);
      if (!copyOut(`tie-${i}`, profile.images[tie.service]!, tie.image_path, dest)) refuse("image_not_tied", `${tie.image_path} could not be read from the ${tie.service} image.`);
      const isFile = lstatSync(source).isFile();
      const files = isFile ? [""] : filesUnder(source);
      const differing = files.filter((file) => {
        const inImage = join(runDir, dest, file);
        return !existsSync(inImage) || !lstatSync(inImage).isFile() || sha256Hex(readFileSync(inImage)) !== sha256Hex(readFileSync(join(source, file)));
      });
      rmSync(join(runDir, dest), { recursive: true, force: true });
      if (differing.length > 0) refuse("image_not_tied", `the ${tie.service} image does not hold ${tie.repository}:${tie.repository_path} as the repository has it: ${differing.length} of ${files.length} file(s) differ or are missing (first: ${differing[0] || tie.repository_path}).`);
      tieRecords.push({ ...tie, files: files.length });
    }

    // 7. The two images of the target: the published one with the one file replaced, unless they were built above.
    const imageIds: Record<string, string | null> = { original: null, fault: null };
    for (const variant of ["original", "fault"] as const) {
      if (!builtMode) {
        const holder = `opro-variant-${variant}`;
        const ok =
          inner(`layer-${variant}-create`, ["create", "--name", holder, profile.images[profile.target.service]!], 120_000).exitCode === 0 &&
          inner(`layer-${variant}-copy`, ["cp", `${RUN_MOUNT}/inputs/target/${variant}/${opts.file}`, `${holder}:${profile.target.source_root}/${opts.file}`], 120_000).exitCode === 0 &&
          inner(`layer-${variant}-commit`, ["commit", holder, tag(variant)], 300_000).exitCode === 0;
        inner(`layer-${variant}-remove`, ["rm", "-f", holder], 60_000);
        if (!ok) throw new SystemProbeFailure(`the ${variant} image could not be made (see ${stages[stages.length - 1]!.log}).`);
      }
      const id = inner(`image-id-${variant}`, ["image", "inspect", "--format", "{{.Id}}", tag(variant)], 30_000);
      imageIds[variant] = id.exitCode === 0 ? id.stdout.trim() : null;
      if (!imageIds[variant]) throw new SystemProbeFailure(`the ${variant} image is not in the inner daemon's store.`);
    }

    // 8. Which services start, read from the compose files themselves.
    const deployDir = `${RUN_MOUNT}/inputs/repos/${profile.deploy.repository}`;
    const runFiles = (dir: string): string[] => [...(profile.deploy.env_file ? ["--env-file", `${dir}/${profile.deploy.env_file}`] : []), ...profile.deploy.compose_files.flatMap((file) => ["-f", `${dir}/${file}`])];
    const baseFiles = runFiles(deployDir);
    const configured = inner("compose-config", ["compose", "--project-directory", deployDir, ...baseFiles, "config", "--format", "json"], 120_000);
    let config: unknown = null;
    try {
      config = JSON.parse(configured.stdout);
    } catch {
      config = null;
    }
    const allServices = startedServices(config, undefined);
    const startList = startedServices(config, profile.deploy.services);
    if (configured.exitCode !== 0 || !allServices || !startList) throw new SystemProbeFailure(`the compose files could not be read (see ${stages[stages.length - 1]!.log}).`);
    const strangers = Object.keys(profile.images).filter((service) => !allServices.includes(service));
    if (strangers.length > 0) refuse("unknown_service", `the profile names images for services the compose files do not define: ${strangers.join(", ")}.`);
    const unpinned = [...startList, profile.tests.service].filter((service) => !profile.images[service]);
    if (unpinned.length > 0) refuse("unknown_service", `these services would start with no pinned image in the profile: ${[...new Set(unpinned)].join(", ")}.`);
    // A bind mount whose source is missing would be created as an empty folder by Docker, and the service that
    // reads it would fail far from the cause. Every source inside the deploy repository must be there.
    const missingSources: string[] = [];
    for (const service of startList) {
      const volumes = (config as { services: Record<string, { volumes?: Array<{ type?: string; source?: string }> }> }).services[service]?.volumes ?? [];
      for (const volume of volumes) {
        if (volume.type !== "bind" || typeof volume.source !== "string" || !volume.source.startsWith(`${deployDir}/`)) continue;
        if (!existsSync(join(runDir, volume.source.slice(RUN_MOUNT.length + 1)))) missingSources.push(`${service}: ${volume.source.slice(deployDir.length + 1)}`);
      }
    }
    if (missingSources.length > 0) refuse("missing_mount_source", `the compose files mount paths the ${profile.deploy.repository} repository does not hold at its commit: ${missingSources.join(", ")}.`);
    if (!startList.includes(profile.target.service)) refuse("unknown_service", `the target service ${profile.target.service} is not among the services that start.`);

    // 9. The runs: the original twice, then the fault.
    const runs: SystemRunRecord["runs"] = {};
    let nested: SystemRunRecord["isolation"]["nested"] = "not_run";
    const testArgs = [...profile.tests.command, ...(opts.tests && opts.tests.length > 0 ? (profile.tests.select ? [profile.tests.select.flag, opts.tests.join(profile.tests.select.separator)] : opts.tests) : [])];
    for (const [run, variant] of [["original_1", "original"], ["original_2", "original"], ["fault", "fault"]] as const) {
      const runStarted = now();
      const project = `opro-${run.replace("_", "-")}`;
      const problems: string[] = [];
      for (const dir of ["mark", "tests", "check"]) {
        mkdirSync(join(runDir, "runs", run, dir), { recursive: true });
        chmodSync(join(runDir, "runs", run, dir), 0o777);
      }
      writeFileAtomic(join(runDir, "runs", run, "override.yml"), `${JSON.stringify(overrideFor(profile, startList, run, tag(variant)), null, 2)}\n`);
      // Each run deploys from its own copy of the deploy repository on the outer container's own disk, not from
      // the mounted run folder: a service that watches a file another service writes (a flag file, say) gets its
      // change notices at once there, and late or never across a folder shared from the host. It also leaves the
      // run folder's inputs untouched. What the run writes into its copy is brought back afterwards.
      const work = `/opro-work/${run}`;
      const runDeploy = `${work}/deploy`;
      const copied = stage(`${run}-copy-deploy`, ["sh", "-c", `rm -rf ${work} && mkdir -p ${work} && cp -a ${deployDir} ${runDeploy} && touch ${work}/.stamp`], 300_000);
      if (copied.exitCode !== 0) problems.push("the deploy repository could not be copied inside the outer container.");
      const compose = ["compose", "-p", project, "--project-directory", runDeploy, ...runFiles(runDeploy), "-f", `${RUN_MOUNT}/runs/${run}/override.yml`];
      const upArgs = [...compose, "up", "--detach", "--no-build", "--pull", "never", ...(profile.deploy.services ?? [])];
      let up = inner(`${run}-up`, upArgs, profile.deploy.health_deadline_seconds * 1000);
      // `up` gives up when a service another one waits for is not healthy in time. It is asked again, at most
      // twice, after the slow service has been helped; the run records each retry.
      let started = up.exitCode === 0;
      let upAttempts = 1;
      let healthy = false;
      // A service with a small memory cap can starve while its own program file is read into a cold file cache,
      // and never become healthy. So a service still not healthy after a minute has its files read once from
      // outside its memory cap, and half a minute later, if it is still not healthy, is restarted once. Both are
      // recorded. It is the same for every run, original and fault, and happens before any test.
      const aids: DeployAid[] = [];
      {
        const upAt = now();
        const deadline = upAt + profile.deploy.health_deadline_seconds * 1000;
        let readyOnce = false;
        const warmedAt = new Map<string, number>();
        const restarted = new Set<string>();
        while (now() < deadline && now() < sessionEnd) {
          const rows = parseComposePs(host.exec(outer!, ["docker", ...compose, "ps", "--all", "--format", "json"], 60_000).stdout);
          const ready = systemReady(rows, [profile.target.service]);
          if (started && ready && readyOnce) {
            healthy = true;
            break;
          }
          readyOnce = started && ready;
          if (!ready && (now() - upAt >= 60_000 || !started)) {
            for (const row of rows.filter((r) => r.State === "running" && r.Health !== "" && r.Health !== "healthy")) {
              const cid = host.exec(outer!, ["docker", ...compose, "ps", "-q", row.Service], 60_000).stdout.trim().split("\n")[0] ?? "";
              if (!/^[0-9a-f]{12,64}$/.test(cid)) continue;
              if (!warmedAt.has(row.Service)) {
                // Docker refuses to export straight to a device, so the stream goes through a pipe.
                const read = stage(`${run}-warm-${row.Service}`, ["sh", "-c", `set -o pipefail 2>/dev/null; docker export ${cid} | cat > /dev/null`], 300_000);
                warmedAt.set(row.Service, now());
                if (read.exitCode === 0) aids.push({ service: row.Service, action: "files_read_once", after_seconds: Math.round((now() - upAt) / 1000) });
              } else if (!restarted.has(row.Service) && now() - warmedAt.get(row.Service)! >= 30_000) {
                inner(`${run}-restart-${row.Service}`, ["restart", cid], 120_000);
                restarted.add(row.Service);
                aids.push({ service: row.Service, action: "restarted_once", after_seconds: Math.round((now() - upAt) / 1000) });
              }
            }
          }
          if (!started) {
            if (upAttempts >= 3) break;
            sleep(15_000);
            up = inner(`${run}-up-again-${upAttempts}`, upArgs, profile.deploy.health_deadline_seconds * 1000);
            upAttempts++;
            started = up.exitCode === 0;
            aids.push({ service: "(system)", action: "start_retried", after_seconds: Math.round((now() - upAt) / 1000) });
            continue;
          }
          sleep(5000);
        }
      }
      inner(`${run}-ps-before`, [...compose, "ps", "--all", "--format", "json"], 60_000);
      if (!healthy) problems.push(started ? `not every service was healthy within ${profile.deploy.health_deadline_seconds} s.` : "the system did not start.");

      // The running target is the image that was made, holding the expected file.
      const state = (): { id: string; image: string; restarts: string; startedAt: string; running: string } | null => {
        const cid = host.exec(outer!, ["docker", ...compose, "ps", "-q", profile.target.service], 60_000).stdout.trim().split("\n")[0] ?? "";
        if (cid === "") return null;
        const parts = host.exec(outer!, ["docker", "inspect", "--format", "{{.Image}}|{{.RestartCount}}|{{.State.StartedAt}}|{{.State.Running}}", cid], 60_000).stdout.trim().split("|");
        return parts.length === 4 ? { id: cid, image: parts[0]!, restarts: parts[1]!, startedAt: parts[2]!, running: parts[3]! } : null;
      };
      const before = healthy ? state() : null;
      let imageChecked = false;
      if (before && builtMode) {
        // An image built from the repository may hold only compiled code, so there is no source file to compare:
        // the image's id is the check.
        imageChecked = before.image === imageIds[variant];
        if (!imageChecked) problems.push("the target container does not run the image that was built for this run.");
      } else if (before) {
        const copied = inner(`${run}-check-file`, ["cp", `${before.id}:${profile.target.source_root}/${opts.file}`, `${RUN_MOUNT}/runs/${run}/check/target-file`], 60_000).exitCode === 0;
        const inContainer = join(runDir, "runs", run, "check", "target-file");
        const sameFile = copied && existsSync(inContainer) && sha256Hex(readFileSync(inContainer)) === sha256Hex(variants[variant]);
        imageChecked = before.image === imageIds[variant] && sameFile;
        if (before.image !== imageIds[variant]) problems.push("the target container does not run the image that was made for this run.");
        else if (!sameFile) problems.push(`the target container's ${opts.file} is not the file this run made.`);
      }
      const markDir = join(runDir, "runs", run, "mark");
      const markerLoaded = existsSync(join(markDir, MARK_LOADED));
      const markerBefore = existsSync(join(markDir, MARK_RAN));

      if (healthy && nested === "not_run" && profile.isolation_probe) {
        const probe = inner(`${run}-isolation-nested`, [...compose, "run", "--rm", "--no-deps", "-T", "--entrypoint", "node", profile.isolation_probe.service, "-e", PROBE_SOURCE], 120_000);
        const line = probe.stdout.split("\n").find((text) => text.startsWith("OPRO-PROBE "));
        try {
          nested = line ? (JSON.parse(line.slice("OPRO-PROBE ".length)) as Record<string, unknown>) : { problem: "the probe printed no report" };
        } catch {
          nested = { problem: "the probe's report could not be read" };
        }
        const n = nested as Record<string, unknown>;
        const bad: string[] = [];
        // With no report nothing was observed: say only that, never a finding the probe did not make.
        if (n.problem) bad.push(`${String(n.problem)} (the probe could not run in the ${profile.isolation_probe.service} image; see ${stages[stages.length - 1]!.log}).`);
        else if (n.users_visible !== false) bad.push("a host home folder is visible inside a service container.");
        if (!n.problem && n.network_reachable !== false) bad.push("an outside address can be reached from inside the system.");
        if (!n.problem && n.run_mount_visible !== false) bad.push("the run folder is visible inside a service container that was not given it.");
        if (Array.isArray(n.env_names) && (n.env_names as unknown[]).some((key) => String(key).startsWith(SENTINEL_PREFIX))) bad.push("a variable of the host's shell is visible inside a service container.");
        if (bad.length > 0) {
          inner(`${run}-down`, [...compose, "down", "--volumes", "--remove-orphans", "--timeout", "20"], 300_000);
          refuse("isolation_failed", `the isolation check inside the system failed, so no test was run: ${bad.join(" ")}`);
        }
      }

      let testsEnded = false;
      let tests: SystemTest[] = [];
      let reportProblems: string[] = [];
      if (healthy) {
        const testContainer = `opro-tests-${run.replace("_", "-")}`;
        const ran = inner(`${run}-tests`, [...compose, "run", "--rm", "--no-deps", "-T", "--name", testContainer, profile.tests.service, ...testArgs], profile.tests.deadline_seconds * 1000);
        testsEnded = !ran.timedOut && ran.exitCode !== null;
        if (ran.timedOut) inner(`${run}-tests-kill`, ["rm", "-f", testContainer], 60_000);
      }
      // The marker is read now, before teardown: shutdown code runs at teardown too.
      const markerRan = existsSync(join(markDir, MARK_RAN));
      if (healthy) {
        const resultsDir = join(runDir, "runs", run, "tests");
        const report = readJunit(filesUnder(resultsDir).filter((file) => file.endsWith(".xml")).map((file) => readFileSync(join(resultsDir, file), "utf8")), profile.tests.results.flavor);
        tests = report.tests;
        reportProblems = report.problems;
      }
      const after = healthy ? state() : null;
      const stable = !!before && !!after && after.id === before.id && after.restarts === before.restarts && after.startedAt === before.startedAt && after.running === "true";
      inner(`${run}-ps-after`, [...compose, "ps", "--all", "--format", "json"], 60_000);
      inner(`${run}-logs`, [...compose, "logs", "--no-color", "--tail", "400"], 120_000);
      inner(`${run}-down`, [...compose, "down", "--volumes", "--remove-orphans", "--timeout", "20"], 300_000);
      // What the system and its tests wrote into the deploy copy (screenshots, a changed flag file) is kept as evidence.
      stage(`${run}-written`, ["sh", "-c", `mkdir -p ${RUN_MOUNT}/runs/${run}/written && cd ${runDeploy} && find . -type f -newer ${work}/.stamp > ${work}/.written && tar cf - -T ${work}/.written | tar xf - -C ${RUN_MOUNT}/runs/${run}/written; rm -rf ${work}`], 300_000);
      const leftovers = leftoversNow();
      runs[run] = {
        project,
        deploy_aids: aids,
        seconds: Math.round((now() - runStarted) / 1000),
        image_checked: imageChecked,
        healthy_before_tests: healthy,
        target_stable: healthy ? stable : false,
        tests_ended: testsEnded,
        report_problems: reportProblems,
        tests,
        marker_loaded: markerLoaded,
        marker_before_tests: markerBefore,
        marker_ran: markerRan,
        problems: [...problems, ...(leftovers.length > 0 ? [`teardown left ${leftovers.length} thing(s) behind (${leftovers.slice(0, 3).join(", ")}).`] : [])],
        leftovers
      };
      // A leftover stops the runs that would follow: they would not start clean.
      if (leftovers.length > 0) break;
    }
    const networkOffThroughout = !!outer && outerReadbackProblems(host.inspectOuter(outer), request("none")).length === 0;
    stopOuter();

    // 10. The verdict and the record.
    const never: SystemRunObservation = { image_checked: false, healthy_before_tests: false, target_stable: false, tests_ended: false, report_problems: [], tests: [], marker_loaded: false, marker_before_tests: false, marker_ran: false, problems: ["the run did not happen, because an earlier run left the inner daemon unclean."] };
    // The Python grammar accepts some text the interpreter refuses to compile. A faulted Python file the service
    // never loaded, when it loaded the original both times, is such a case or looks like one: no claim is made.
    if (python && runs.fault && !runs.fault.marker_loaded && runs.original_1?.marker_loaded && runs.original_2?.marker_loaded) {
      runs.fault.problems.push(`the service loaded ${opts.file} on the original and not with the fault: the faulted file may not be valid Python.`);
    }
    const verdict = classifySystemFault({ original_1: runs.original_1 ?? never, original_2: runs.original_2 ?? never, fault: runs.fault ?? never, function_name: opts.function });
    // A Python fault the interpreter refuses never runs, and a service that loads the file only when asked shows
    // no load marker in any run. So for a Python target a catch counts only when the function ran with the fault.
    if (python && verdict.outcome === "caught" && !(runs.fault?.marker_ran ?? false)) {
      verdict.reasons.push(`a test fails at its assertion, yet ${opts.function} did not run with the fault: the faulted file may not be valid Python, and the failure cannot be tied to the fault.`);
      verdict.outcome = "cant_tell";
      verdict.statement = `Can't tell whether the system tests protect ${opts.function}: ${verdict.reasons[0]}`;
      verdict.caught_by = [];
    }
    if (!networkOffThroughout && verdict.outcome !== "cant_tell") {
      verdict.reasons.push("the outer container's network could not be confirmed off at the end of the runs.");
      verdict.outcome = "cant_tell";
      verdict.statement = `Can't tell whether the system tests protect ${opts.function}: ${verdict.reasons[0]}`;
      verdict.caught_by = [];
    }
    const record: SystemRunRecord = {
      version: SYSTEM_RUN_VERSION,
      run_id: runId,
      tool_version: ORANGEPRO_VERSION,
      profile: { name: profile.name, sha256: sha256Hex(opts.profile) },
      repositories: Object.fromEntries([...needed].sort().map((id) => [id, { commit: profile.repositories[id]!.commit }])),
      target: { service: profile.target.service, repository: profile.target.repository, file: opts.file, function: opts.function, function_sha256: target.function_sha256, lines: target.function.lines },
      fault: { operator: plan.operator, lines: plan.site.lines, bytes: plan.site.bytes, original_text: plan.original_text, replacement_text: plan.replacement_text, original_file_sha256: target.file_sha256, faulted_file_sha256: plan.mutated_file_sha256 },
      assisted: opts.assisted === true,
      expected_behavior: opts.expected_behavior ?? null,
      image: { mode: profile.target.image_mode, label: imageModeLabel(profile.target.image_mode, [opts.file]), original_id: imageIds.original ?? null, fault_id: imageIds.fault ?? null, lockfiles },
      network: { fetch_phase: fetchPhase, pulled, run_phase: "none", off_from_first_container_to_last_test: networkOffThroughout },
      isolation: { outer_argv: outerArgv, readback_problems: readback, inside_outer: outerFacts, nested },
      ties: tieRecords,
      selected_test_files: opts.tests && opts.tests.length > 0 ? opts.tests : null,
      runs,
      stages,
      seconds: Math.round((now() - started) / 1000),
      limits: [...SYSTEM_LIMITS]
    };
    const links = crossRepoLinks({ tests: { repository: profile.tests.repository, root: repoCopy(profile.tests.repository) }, services: [...needed].sort().map((id) => ({ repository: id, root: repoCopy(id) })) });
    const lines = renderSystemProbe(record, verdict, links);
    writeFileAtomic(join(runDir, "static-links.json"), recordBytes(links));
    writeFileAtomic(join(runDir, "summary.md"), `${lines.join("\n")}\n`);
    writeFileAtomic(join(runDir, "system-run.json"), recordBytes(record));
    writeFileAtomic(join(runDir, "verdict.json"), recordBytes(verdict));
    rmSync(join(runDir, "build"), { recursive: true, force: true });
    writeRunManifest(runDir, runId, ORANGEPRO_VERSION);
    finished = true;
    return { run_id: runId, run_dir: runDir, record, verdict, links, lines };
  } finally {
    delete process.env[sentinel];
    if (outer) host.stopOuter(outer);
    // A refusal leaves no run folder: nothing was observed. A crash after the outer container ran leaves the folder, without a manifest.
    if (!finished && !existsSync(join(runDir, "stages"))) rmSync(runDir, { recursive: true, force: true });
  }
}

/** A run that could not be carried through after the outer container started: not a refusal, and never a result. */
export class SystemProbeFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemProbeFailure";
  }
}
