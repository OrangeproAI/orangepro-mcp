// The test runner of a chain stage (probe-fault, verify-test, export-tests, actions-run): which one a
// fixture names, what it may pass to it, the command line OrangePro builds, and the reporter that
// signs the stage's account. One description per runner; nothing here is chosen by guessing.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { OPRO_DIR } from "./boundary.js";
import { dynamicProofSpikePath } from "./operations.js";

export const CHAIN_RUNNERS = ["mocha", "vitest", "jest", "node:test"] as const;
export type ChainRunnerName = (typeof CHAIN_RUNNERS)[number];

/** What the fixture's suite command gives a stage: the runner, its allowed options, and the whole suite's paths. */
export interface RunnerPlan {
  name: ChainRunnerName;
  options: string[];
  operands: string[];
}

type Refuse = (detail: string) => never;

export const insideRepoPath = (value: string): boolean => !isAbsolute(value) && !value.startsWith("-") && !value.split(/[\\/]/).includes("..");

/** Where OrangePro's own files are mounted in a stage's container. */
const OPRO_MOUNT = OPRO_DIR;
export const MOCHA_REPORTER_TARGET = `${OPRO_MOUNT}/mocha-reporter.cjs`;
const VITEST_REPORTER_TARGET = `${OPRO_MOUNT}/vitest-reporter.mjs`;
const JEST_REPORTER_TARGET = `${OPRO_MOUNT}/jest-reporter.cjs`;
const VITE_LOADER_TARGET = `${OPRO_MOUNT}/vite-loader.mjs`;
const NODE_TEST_REPORTER_TARGET = `${OPRO_MOUNT}/node-test-reporter.mjs`;
const TSX_CHECK_TARGET = `${OPRO_MOUNT}/tsx-check.mjs`;

export const MOCHA_ENTRY = "node_modules/mocha/bin/mocha.js";
// Mocha would otherwise also read the repository's .mocharc* and package.json "mocha" key, which can add
// files to the selection, skip some, or not run tests at all (dry-run). Only the profile's options apply.
export const MOCHA_NO_REPO_CONFIG = ["--no-config", "--no-package"];
const VITEST_ENTRY = "node_modules/vitest/vitest.mjs";
const JEST_ENTRY = "node_modules/jest/bin/jest.js";

/** The loader a `node --test` suite may name: the project's own tsx, for TypeScript test files. */
const TSX_ENTRY = "node_modules/tsx/package.json";
const ENTRY: Record<Exclude<ChainRunnerName, "node:test">, string> = { mocha: MOCHA_ENTRY, vitest: VITEST_ENTRY, jest: JEST_ENTRY };
const DISPLAY: Record<ChainRunnerName, string> = { mocha: "Mocha", vitest: "Vitest", jest: "Jest", "node:test": "node:test" };
/** The Node majors a `node --test` stage was built and measured on: the runner is Node itself. */
const NODE_TEST_MAJORS = [22];
const usesTsx = (plan: RunnerPlan): boolean => plan.name === "node:test" && plan.options.includes("--import");
/** The major versions each new runner's stage was built and measured on. Mocha is taken as installed, as before. */
const SUPPORTED_MAJORS: Partial<Record<ChainRunnerName, number[]>> = { vitest: [4, 5], jest: [30] };

export const runnerDisplayName = (name: ChainRunnerName): string => DISPLAY[name];

// ── what a fixture may pass ──────────────────────────────────────────────────────

const MOCHA_VALUE_OPTIONS = new Set(["--require", "--ui", "--timeout"]);
const MOCHA_FLAG_OPTIONS = new Set(["--check-leaks", "--exit"]);

function mochaPlan(expanded: string[], refuse: Refuse): RunnerPlan {
  const options: string[] = [];
  const operands: string[] = [];
  for (let i = 1; i < expanded.length; i++) {
    const part = expanded[i] as string;
    if (!part.startsWith("-")) {
      if (!insideRepoPath(part)) refuse(`the test path ${part} is not inside the repository.`);
      operands.push(part);
      continue;
    }
    if (MOCHA_FLAG_OPTIONS.has(part)) {
      options.push(part);
      continue;
    }
    const value = expanded[i + 1];
    if (part === "--reporter") {
      if (typeof value !== "string") refuse("--reporter has no value.");
      i++;
      continue;
    }
    if (!MOCHA_VALUE_OPTIONS.has(part) || typeof value !== "string" || value.startsWith("-")) {
      return refuse(`${part} is not an option a probe takes from the repository (allowed: --require, --ui, --timeout, --check-leaks, --exit).`);
    }
    if (part === "--require" && !insideRepoPath(value)) refuse(`--require ${value} is not inside the repository.`);
    if (part === "--timeout" && !/^[1-9]\d*$/.test(value)) refuse(`--timeout ${value} is not a whole number of milliseconds.`);
    if (part === "--ui" && !/^[a-z-]+$/.test(value)) refuse(`--ui ${value} is not a Mocha interface name.`);
    options.push(part, value);
    i++;
  }
  return { name: "mocha", options, operands };
}

/**
 * Options of a Vitest or Jest suite command. `kept` are passed on (a path inside the repository, or a
 * plain name); `dropped` are the repository's own reporting and mode choices, which OrangePro replaces.
 */
function configuredPlan(
  name: "vitest" | "jest",
  expanded: string[],
  refuse: Refuse,
  rules: { paths: Set<string>; names: Set<string>; droppedFlags: Set<string>; droppedValues: Set<string>; words: Set<string> }
): RunnerPlan {
  const options: string[] = [];
  const operands: string[] = [];
  const allowed = [...rules.paths, ...rules.names].sort().join(", ");
  for (let i = 1; i < expanded.length; i++) {
    let part = expanded[i] as string;
    if (!part.startsWith("-")) {
      if (rules.words.has(part) && operands.length === 0 && options.length === 0) continue;
      if (!insideRepoPath(part)) refuse(`the test path ${part} is not inside the repository.`);
      operands.push(part);
      continue;
    }
    let value: string | undefined;
    const eq = part.indexOf("=");
    if (eq > 0) {
      value = part.slice(eq + 1);
      part = part.slice(0, eq);
    }
    if (rules.droppedFlags.has(part)) continue;
    if (rules.droppedValues.has(part)) {
      if (value === undefined) i++;
      continue;
    }
    if (!rules.paths.has(part) && !rules.names.has(part)) return refuse(`${part} is not an option a probe takes from the repository for ${DISPLAY[name]} (allowed: ${allowed}).`);
    if (value === undefined) {
      value = expanded[i + 1];
      i++;
    }
    if (typeof value !== "string" || value === "" || value.startsWith("-")) return refuse(`${part} has no value.`);
    if (rules.paths.has(part) && !insideRepoPath(value)) refuse(`${part} ${value} is not inside the repository.`);
    if (rules.names.has(part) && !/^[\w@./-]+$/.test(value)) refuse(`${part} ${value} is not a plain name.`);
    options.push(part, value);
  }
  return { name, options, operands };
}

/**
 * A `node --test` suite command: `node --test …`, `node --import tsx --test …` or `tsx --test …` (the
 * same thing). `--test` must be there: a test file run by itself shares one process with whatever
 * reports it. The only loader is the project's own tsx; the only other option is how many files run
 * at once. The option that runs test files inside the runner's own process is refused by name.
 */
function nodeTestPlan(expanded: string[], refuse: Refuse): RunnerPlan {
  const viaTsx = expanded[0] === "tsx";
  let tsx = viaTsx;
  let test = false;
  let concurrency: string | null = null;
  const operands: string[] = [];
  const allowed = "--test, --import tsx, --test-concurrency";
  for (let i = 1; i < expanded.length; i++) {
    let part = expanded[i] as string;
    if (!part.startsWith("-")) {
      if (!test) return refuse(`${expanded[0]} ${part} runs a file by itself, with no --test: a probe runs node:test files only through \`node --test\`, which keeps each test file in a process of its own.`);
      if (!insideRepoPath(part)) refuse(`the test path ${part} is not inside the repository.`);
      operands.push(part);
      continue;
    }
    let value: string | undefined;
    const eq = part.indexOf("=");
    if (eq > 0) {
      value = part.slice(eq + 1);
      part = part.slice(0, eq);
    }
    if (part === "--test" && value === undefined) {
      test = true;
      continue;
    }
    if (part === "--experimental-test-isolation" || part === "--test-isolation") {
      return refuse(`${part} is refused: it can run test files inside the runner's own process, where nothing separates a test from the report about it.`);
    }
    if (part !== "--import" && part !== "--test-concurrency") return refuse(`${part} is not an option a probe takes from the repository for node:test (allowed: ${allowed}).`);
    if (value === undefined) {
      value = expanded[i + 1];
      i++;
    }
    if (typeof value !== "string" || value === "" || value.startsWith("-")) return refuse(`${part} has no value.`);
    if (part === "--import") {
      if (value !== "tsx") return refuse(`--import ${value} is not a loader a probe runs: the only one is the project's own tsx.`);
      tsx = true;
    } else {
      if (!/^[1-9]\d{0,2}$/.test(value)) return refuse(`--test-concurrency ${value} is not a whole number of files.`);
      concurrency = value;
    }
  }
  if (!test) return refuse(`the fixture's commands.full_suite_expanded starts with \`${expanded[0]}\` and has no --test: a probe runs node:test files only through \`node --test\`.`);
  if (tsx && operands.length === 0) return refuse("a node:test suite that loads TypeScript through tsx must name its test files or patterns.");
  return { name: "node:test", options: [...(tsx ? ["--import", "tsx"] : []), ...(concurrency ? ["--test-concurrency", concurrency] : [])], operands };
}

const VITEST_RULES = {
  paths: new Set(["--config", "--dir"]),
  names: new Set(["--project"]),
  droppedFlags: new Set(["--run", "--typecheck", "--coverage", "--silent", "--no-color"]),
  droppedValues: new Set(["--reporter"]),
  words: new Set(["run"])
};
const JEST_RULES = {
  paths: new Set(["--config", "--rootDir"]),
  names: new Set(["--selectProjects"]),
  droppedFlags: new Set(["--ci", "--coverage", "--verbose", "--silent", "--no-color", "--colors", "--runInBand", "-i"]),
  droppedValues: new Set(["--reporters"]),
  words: new Set<string>()
};

/**
 * The runner and its options, from the fixture's full-suite command. Its first word names the runner.
 * Only options that say which tests there are and how the project is set up are taken; the repository's
 * reporter is replaced by OrangePro's. Anything else refuses the run.
 */
export function runnerPlanOf(expanded: unknown, refuse: Refuse): RunnerPlan {
  if (!Array.isArray(expanded) || expanded.length === 0 || !expanded.every((part) => typeof part === "string")) {
    return refuse("the fixture's commands.full_suite_expanded must be a test runner's command line (a list of strings).");
  }
  const words = expanded as string[];
  switch (words[0]) {
    case "mocha":
      return mochaPlan(words, refuse);
    case "vitest":
      return configuredPlan("vitest", words, refuse, VITEST_RULES);
    case "jest":
      return configuredPlan("jest", words, refuse, JEST_RULES);
    case "node":
    case "tsx":
      return nodeTestPlan(words, refuse);
    default:
      return refuse(`the fixture's commands.full_suite_expanded starts with \`${words[0]}\`; the runners a probe can run are mocha, vitest, jest and node:test (node --test, tsx --test).`);
  }
}

// ── what is installed ────────────────────────────────────────────────────────────

/** The runner's installed version in the checkout's own node_modules, or why it cannot be used. */
export function installedRunner(sourceRoot: string, plan: RunnerPlan, imageNode?: string | null): { version: string } | { problem: string } {
  if (plan.name === "node:test") {
    // The runner is the Node of the fixture's image; nothing is installed for it but the loader, when one is named.
    const major = /^v(\d+)\./.exec(String(imageNode ?? ""))?.[1];
    if (!major) return { problem: "a node:test fixture must say which Node its image holds (environment.node, like v22.23.3): the runner is Node itself." };
    if (!NODE_TEST_MAJORS.includes(Number(major))) return { problem: `the fixture's image holds Node ${String(imageNode).slice(1)}; a probe runs node:test on Node ${NODE_TEST_MAJORS.join(" and ")} only.` };
    if (usesTsx(plan) && !existsSync(join(sourceRoot, TSX_ENTRY))) return { problem: `${sourceRoot} has no node_modules/tsx: install the fixture first (inside the boundary).` };
    return { version: String(imageNode).slice(1) };
  }
  const name = plan.name;
  const pkgFile = join(sourceRoot, "node_modules", name, "package.json");
  if (!existsSync(join(sourceRoot, ENTRY[name])) || !existsSync(pkgFile)) return { problem: `${sourceRoot} has no node_modules/${plan.name}: install the fixture first (inside the boundary).` };
  let version = "unknown";
  try {
    version = String((JSON.parse(readFileSync(pkgFile, "utf8")) as { version?: unknown }).version ?? "unknown");
  } catch {
    version = "unknown";
  }
  const majors = SUPPORTED_MAJORS[name];
  if (majors && !majors.includes(Number(version.split(".")[0]))) {
    return { problem: `${sourceRoot} has ${DISPLAY[plan.name]} ${version} installed; a probe runs ${DISPLAY[plan.name]} ${majors.join(" and ")} only.` };
  }
  return { version };
}

export const runnerEntryExists = (sourceRoot: string, plan: RunnerPlan): boolean =>
  plan.name === "node:test" ? !usesTsx(plan) || existsSync(join(sourceRoot, TSX_ENTRY)) : existsSync(join(sourceRoot, ENTRY[plan.name]));

// ── the command lines ────────────────────────────────────────────────────────────

/**
 * A test stage's command. `files` are the selected test files; null is the whole suite as the fixture
 * names it. Vitest and Jest load the repository's own config; the options after it are forced over it:
 * one try per test, no stop at the first failure, a focused test fails the run instead of narrowing it,
 * an empty run fails, and OrangePro's reporter is the only one. `version` is the installed runner's.
 */
export function testArgv(plan: RunnerPlan, files: string[] | null, version?: string): string[] {
  const paths = files ?? plan.operands;
  switch (plan.name) {
    case "mocha":
      return ["node", MOCHA_ENTRY, ...MOCHA_NO_REPO_CONFIG, ...plan.options, "--reporter", MOCHA_REPORTER_TARGET, ...paths];
    case "vitest":
      return [
        "node",
        VITEST_ENTRY,
        "run",
        ...paths,
        ...plan.options,
        "--configLoader",
        "runner",
        "--reporter",
        VITEST_REPORTER_TARGET,
        "--pool",
        "forks",
        "--retry",
        "0",
        "--bail",
        "0",
        "--allowOnly=false",
        "--passWithNoTests=false",
        "--coverage.enabled=false",
        // Vitest 5 keeps a cache of transformed modules under node_modules, which a stage mounts read-only.
        ...(Number(String(version ?? "").split(".")[0]) >= 5 ? ["--fsModuleCachePath", "/tmp/opro-vitest-cache"] : [])
      ];
    case "jest":
      return [
        "node",
        JEST_ENTRY,
        ...plan.options,
        "--ci",
        "--reporters",
        JEST_REPORTER_TARGET,
        "--cacheDirectory",
        "/tmp/opro-jest-cache",
        "--bail=0",
        "--passWithNoTests=false",
        "--coverage=false",
        "--watchAll=false",
        // Every test file runs in a worker process, never in the reporter's: Jest uses workers whenever a
        // worker memory limit is set, and this one is never reached.
        "--workerIdleMemoryLimit=64G",
        ...(files ? ["--runTestsByPath", ...paths] : paths)
      ];
    case "node:test":
      // Each test file runs in a process of its own (the default, never changed); OrangePro's reporter is the only one.
      return ["node", ...plan.options, "--test", "--test-reporter", NODE_TEST_REPORTER_TARGET, "--test-reporter-destination", "stdout", ...paths];
  }
}

const configOf = (plan: RunnerPlan): string[] => {
  const at = plan.options.indexOf("--config");
  return at >= 0 ? ["--config", plan.options[at + 1]!] : [];
};

/** The stage that asks the container whether the faulty file is still a program. */
export function syntaxArgv(plan: RunnerPlan, targetPosix: string): string[] {
  // A Vitest project's file goes through the project's own Vite: `node --check` cannot read TypeScript.
  if (plan.name === "vitest") return ["node", VITE_LOADER_TARGET, "--check", targetPosix, ...configOf(plan)];
  // A file the project's tsx loads is read the way tsx reads it: `node --check` cannot read TypeScript.
  if (usesTsx(plan)) return ["node", TSX_CHECK_TARGET, targetPosix];
  return ["node", "--check", targetPosix];
}

/** Where the witness is mounted: a Vitest project's witness is an ES module its Vite loads. */
export const witnessTarget = (plan: RunnerPlan): string => `${OPRO_MOUNT}/witness.${plan.name === "vitest" ? "mjs" : "cjs"}`;

export function witnessArgv(plan: RunnerPlan): string[] {
  if (plan.name === "vitest") return ["node", VITE_LOADER_TARGET, "--run", witnessTarget(plan), ...configOf(plan)];
  return ["node", ...(usesTsx(plan) ? ["--import", "tsx"] : []), witnessTarget(plan)];
}

// ── OrangePro's own files in the container ───────────────────────────────────────

const spike = (file: string): string => resolve(dirname(dynamicProofSpikePath()), file);

/** The reporter of the stage, and for Vitest the loader its syntax and witness stages use. */
export function runnerMounts(plan: RunnerPlan): Array<{ source: string; target: string; role: string }> {
  switch (plan.name) {
    case "mocha":
      return [{ source: spike("dynamic-proof-mocha-reporter.cjs"), target: MOCHA_REPORTER_TARGET, role: "<reporter>" }];
    case "vitest":
      return [
        { source: spike("chain-vitest-reporter.mjs"), target: VITEST_REPORTER_TARGET, role: "<reporter>" },
        { source: spike("chain-vite-loader.mjs"), target: VITE_LOADER_TARGET, role: "<loader>" }
      ];
    case "jest":
      return [{ source: spike("chain-jest-reporter.cjs"), target: JEST_REPORTER_TARGET, role: "<reporter>" }];
    case "node:test":
      return [
        { source: spike("node-test-reporter.mjs"), target: NODE_TEST_REPORTER_TARGET, role: "<reporter>" },
        ...(usesTsx(plan) ? [{ source: spike("chain-tsx-check.mjs"), target: TSX_CHECK_TARGET, role: "<loader>" }] : [])
      ];
  }
}

// ── what a new test looks like ───────────────────────────────────────────────────

/** The calls that define one test in a file run by this runner. */
export function testCallNames(name: ChainRunnerName): string[] {
  return name === "mocha" ? ["it"] : ["it", "test"];
}

// ── a workspace: every node_modules, a build after a change, the manager offline ──

/**
 * The `node_modules` folders of a checkout besides the root's: one per workspace package that has its
 * own. Folders inside a `node_modules` are not looked into. Repository-relative, `/`-separated, sorted.
 */
export function workspaceNodeModules(sourceRoot: string, maxDepth = 6, cap = 400): string[] {
  const found: string[] = [];
  const walk = (abs: string, rel: string, depth: number): void => {
    if (found.length >= cap || depth > maxDepth) return;
    let names: string[];
    try {
      names = readdirSync(abs).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name === ".git" || name === ".orangepro") continue;
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(childAbs);
      } catch {
        continue;
      }
      if (name === "node_modules") {
        if (rel !== "" && (stat.isDirectory() || stat.isSymbolicLink())) found.push(childRel);
        continue;
      }
      if (stat.isDirectory()) walk(childAbs, childRel, depth + 1);
    }
  };
  walk(sourceRoot, "", 0);
  return found;
}

export const OPRO_BIN_DIR = `${OPRO_MOUNT}/bin`;
/** The image's own search path, with OrangePro's folder of manager commands first. */
// The project's own bin folder comes LAST: a test that starts a tool the project installed (as it would when the
// manager runs the test script) finds it, and nothing the project installed can stand in for node or a system tool.
export const STAGE_PATH = `${OPRO_BIN_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/work/repo/node_modules/.bin`;
/** Where the install stage keeps corepack's copy of the pinned manager: inside the checkout's own node_modules, so later stages find it with the network off. */
export const COREPACK_KEEP = "node_modules/.opro-corepack";

/**
 * The package managers the install stage kept (pnpm, yarn), as small command files a stage can run by
 * name with no network: each starts the kept copy with node. Empty when nothing was kept.
 */
export function keptManagerCommands(sourceRoot: string): Array<{ name: string; script: string }> {
  const out: Array<{ name: string; script: string }> = [];
  const base = join(sourceRoot, COREPACK_KEEP, "v1");
  for (const name of ["pnpm", "yarn"]) {
    let versions: string[];
    try {
      versions = readdirSync(join(base, name)).filter((entry) => /^\d+\.\d+\.\d+/.test(entry)).sort();
    } catch {
      continue;
    }
    const version = versions[versions.length - 1];
    if (!version) continue;
    const dir = join(base, name, version);
    let bin: string | null = null;
    for (const meta of ["package.json", ".corepack"]) {
      try {
        const value = (JSON.parse(readFileSync(join(dir, meta), "utf8")) as { bin?: unknown }).bin;
        const entry = typeof value === "string" ? value : Array.isArray(value) ? null : value && typeof value === "object" ? (value as Record<string, unknown>)[name] : null;
        if (typeof entry === "string" && insideRepoPath(entry.replace(/^\.\//, ""))) {
          bin = entry.replace(/^\.\//, "");
          break;
        }
      } catch {
        continue;
      }
    }
    if (!bin || !existsSync(join(dir, bin))) continue;
    out.push({ name, script: `#!/bin/sh\nexec node "/work/repo/${COREPACK_KEEP}/v1/${name}/${version}/${bin}" "$@"\n` });
  }
  return out;
}

export interface BuildPlan {
  /** The fixture's command, as written. */
  fixture_command: string[];
  /** What runs in the copy. */
  argv: string[];
}

const BUILD_TOKEN = /^[\w@.:=/+-]+$/;

/**
 * The repository's build, from the fixture's `commands.build`: a package manager by name (`pnpm build`,
 * `npm run build`), or a command the repository installed (`node_modules/.bin/<name>`). Plain words only:
 * nothing is run through a shell. Null when the fixture names none.
 */
export function buildPlanOf(command: unknown, sourceRoot: string, refuse: Refuse): BuildPlan | null {
  if (command === undefined || command === null) return null;
  if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string" && BUILD_TOKEN.test(part)) || (command[0] as string).startsWith("-")) {
    return refuse("the fixture's commands.build must be a command line of plain words (a list of strings; nothing is run through a shell).");
  }
  const words = command as string[];
  const first = words[0]!;
  if (first.includes("/") || first === "." || first === "..") return refuse(`the fixture's commands.build starts with ${first}: name a package manager (npm, pnpm, yarn) or a command installed in node_modules/.bin.`);
  if (first === "npm" || first === "pnpm" || first === "yarn") return { fixture_command: words, argv: words };
  if (!existsSync(join(sourceRoot, "node_modules", ".bin", first))) {
    return refuse(`the fixture's commands.build starts with ${first}, which is not installed in ${sourceRoot}/node_modules/.bin.`);
  }
  return { fixture_command: words, argv: [`node_modules/.bin/${first}`, ...words.slice(1)] };
}
