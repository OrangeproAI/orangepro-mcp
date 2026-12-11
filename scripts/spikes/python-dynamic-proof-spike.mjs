#!/usr/bin/env node
// Python dynamic-proof mechanism. It proves only a targeted sentinel mutation killed
// by the exact pytest assertion, and otherwise fails closed with redacted diagnostics.

import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_MARKERS = ["pyproject.toml", "setup.cfg", "setup.py", "pytest.ini", ".pytest.ini", "tox.ini"];

function usage() {
  return [
    "Usage: node scripts/spikes/python-dynamic-proof-spike.mjs --root <repo> --test <nodeid> --target <rel.py> --func <name> [--mode sentinel|equivalent] [--python-runner auto|<command>] [--skip-preflight] [--preflight] [--json]",
    "",
    "Only an exact pytest function selector and an annotation-aware, type-compatible sentinel may mint proof."
  ].join("\n");
}

function parseArgs(argv) {
  const out = { mode: "sentinel", json: false, preflight: false, skipPreflight: false, pythonRunner: "auto", timeoutMs: 30000, explicitTimeout: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") { out.json = true; continue; }
    if (arg === "--preflight") { out.preflight = true; continue; }
    if (arg === "--skip-preflight") { out.skipPreflight = true; continue; }
    if (!arg.startsWith("--")) throw new Error(`Unexpected positional arg: ${arg}`);
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = argv[++i];
    if (!value) throw new Error(`Missing value for ${arg}`);
    out[key] = value;
    if (key === "timeoutMs") out.explicitTimeout = true;
  }
  for (const required of out.preflight ? ["root", "test"] : ["root", "test", "target", "func"]) {
    if (!out[required]) throw new Error(`Missing required --${required.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  const timeoutMs = Number(out.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("--timeout-ms must be positive");
  out.timeoutMs = timeoutMs;
  if (!['sentinel', 'equivalent'].includes(out.mode)) throw new Error("--mode must be sentinel or equivalent");
  if (typeof out.pythonRunner !== "string" || out.pythonRunner.trim() === "") throw new Error("--python-runner must be auto or a non-empty command");
  if (out.preflight && out.skipPreflight) throw new Error("--preflight and --skip-preflight cannot be combined");
  return out;
}

function inside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function contained(root, rel) {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, rel);
  const relative = path.relative(absRoot, abs);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Path escapes root: ${rel}`);
  return { absRoot, abs, rel: relative.split(path.sep).join("/") };
}

function copyRoot(root, dest) {
  // Copy the folder a symbolic-link root points to, and no link inside it: a link would be copied as a
  // link, and the mutation written through it into the user's own files.
  const realRoot = realpathSync(root);
  cpSync(realRoot, dest, {
    recursive: true,
    dereference: false,
    filter(src) {
      if (src !== realRoot && lstatSync(src).isSymbolicLink()) return false;
      const base = path.basename(src);
      // Cargo build output is not source and may be written concurrently by a
      // native extension build. Keep Cargo manifests and the source itself.
      if (base === "target" && existsSync(path.join(path.dirname(src), "Cargo.toml"))) return false;
      return ![".git", ".orangepro", ".pytest_cache", "__pycache__", ".venv", "venv", "node_modules"].includes(base);
    }
  });
}

function cleanEnv(repoRoot) {
  const keep = {};
  for (const key of ["PATH", "HOME", "SystemRoot", "WINDIR"]) if (process.env[key]) keep[key] = process.env[key];
  keep.PYTHONDONTWRITEBYTECODE = "1";
  if (repoRoot) keep.PYTHONPATH = [repoRoot, ...(existsSync(path.join(repoRoot, "src")) ? [path.join(repoRoot, "src")] : [])].join(path.delimiter);
  return keep;
}

/** The nearest bounded project that owns the selected test file. */
function pythonProjectRoot(repoRoot, testRel) {
  const root = path.resolve(repoRoot);
  const testAbs = path.resolve(root, testRel.split("::", 1)[0]);
  if (!inside(root, testAbs)) throw new Error(`Path escapes root: ${testRel}`);
  let dir = path.dirname(testAbs);
  for (;;) {
    if (PROJECT_MARKERS.some((marker) => existsSync(path.join(dir, marker)))) return dir;
    if (dir === root) return root;
    const parent = path.dirname(dir);
    if (parent === dir || !inside(root, parent)) return root;
    dir = parent;
  }
}

function pyprojectUsesUv(file) {
  try { return /^\s*\[tool\.uv\]/m.test(readFileSync(file, "utf8")); } catch { return false; }
}

function commandAvailable(command, env) {
  const result = spawnSync(command, ["--version"], { env, encoding: "utf8", stdio: ["ignore", "ignore", "ignore"], timeout: 5000 });
  return !result.error && typeof result.status === "number";
}

/** Parse a configured command into argv without invoking a shell. */
function commandArgv(command) {
  const argv = [];
  let token = "";
  let quote = null;
  let escaped = false;
  let started = false;
  for (const ch of command.trim()) {
    if (ch === "\0") throw new Error("python runner command contains NUL");
    if (escaped) {
      token += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else token += ch;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\") escaped = true;
      else token += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\") {
      escaped = true;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        argv.push(token);
        token = "";
        started = false;
      }
    } else {
      token += ch;
      started = true;
    }
  }
  if (escaped || quote) throw new Error("python runner command has an unterminated quote or escape");
  if (started) argv.push(token);
  if (!argv[0]) throw new Error("python runner command is empty");
  return argv;
}

function ancestorDirs(projectRoot, repoRoot) {
  const dirs = [];
  let dir = projectRoot;
  for (;;) {
    dirs.push(dir);
    if (dir === repoRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir || !inside(repoRoot, parent)) break;
    dir = parent;
  }
  return dirs;
}

/**
 * Select one manager from the test project upward (bounded by the copied repo). The
 * returned object is immutable by convention and reused verbatim for baseline/mutant.
 */
function pythonRunnerPlan(repoRoot, projectRoot, sourceRepoRoot, sourceProjectRoot, configuredRunner) {
  const root = path.resolve(repoRoot);
  const env = cleanEnv(projectRoot);
  // A copied workspace must import the copied source, not the user's installed
  // project. Keep the bounded project first and include its containing repo.
  env.PYTHONPATH = [...new Set([projectRoot, root, ...(existsSync(path.join(projectRoot, "src")) ? [path.join(projectRoot, "src")] : []), ...(existsSync(path.join(root, "src")) ? [path.join(root, "src")] : [])])].join(path.delimiter);
  const fallback = [];
  const base = { cwd: projectRoot, displayCwd: sourceProjectRoot, env, fallback };
  if (configuredRunner !== "auto") {
    const argv = commandArgv(configuredRunner);
    let command = argv[0];
    if ((command.includes("/") || command.includes(path.sep)) && !path.isAbsolute(command)) {
      const sourceCommand = path.resolve(sourceProjectRoot, command);
      if (existsSync(sourceCommand)) command = sourceCommand;
    }
    return { ...base, command, args: argv.slice(1), manager: "custom" };
  }
  // Reuse an original prepared interpreter before even considering uv. A locked
  // uv invocation can still build the copied workspace, invalidating the budget.
  for (const dir of [...new Set([sourceProjectRoot, sourceRepoRoot])]) {
    const python = path.join(dir, ".venv", "bin", "python");
    if (existsSync(python)) return { ...base, command: python, args: ["-m", "pytest"], manager: "venv", environment: "existing" };
  }
  const dirs = ancestorDirs(projectRoot, root);
  const sourceDirs = ancestorDirs(sourceProjectRoot, path.resolve(sourceRepoRoot));
  const firstWith = (marker) => dirs.find((dir) => existsSync(path.join(dir, marker)));
  const firstUvConfig = dirs.find((dir) => pyprojectUsesUv(path.join(dir, "pyproject.toml")));
  const external = [
    { found: firstWith("uv.lock"), command: "uv", args: ["run", "--frozen", "python", "-m", "pytest"], manager: "uv" },
    { found: firstUvConfig, command: "uv", args: ["run", "python", "-m", "pytest"], manager: "uv" },
    { found: firstWith("poetry.lock"), command: "poetry", args: ["run", "python", "-m", "pytest"], manager: "poetry" },
    { found: firstWith("pdm.lock"), command: "pdm", args: ["run", "python", "-m", "pytest"], manager: "pdm" }
  ];
  for (const candidate of external) {
    if (!candidate.found) continue;
    if (commandAvailable(candidate.command, env)) {
      if (candidate.manager !== "uv") return { ...base, command: candidate.command, args: candidate.args, manager: candidate.manager };
      const sourceDir = sourceDirs[dirs.indexOf(candidate.found)];
      const sourceVenv = [sourceProjectRoot, sourceDir].filter(Boolean).flatMap((dir) => [".venv", "venv"].map((name) => path.join(dir, name))).find((dir) => existsSync(path.join(dir, "bin", "python")));
      if (sourceVenv) {
        // uv run --frozen still syncs and rebuilds the local project. --no-sync
        // against an existing matching environment leaves the user environment
        // untouched; PYTHONPATH points at the isolated source copy above.
        env.UV_PROJECT_ENVIRONMENT = sourceVenv;
        return { ...base, command: "uv", args: ["run", "--no-sync", ...(candidate.args.includes("--frozen") ? ["--frozen"] : []), "python", "-m", "pytest"], manager: "uv", environment: "existing" };
      }
      // Install locked dependencies into the disposable copy without compiling
      // the root project or any workspace member. A missing import fails closed.
      return { ...base, command: "uv", args: ["run", "--no-sync", ...(candidate.args.includes("--frozen") ? ["--frozen"] : []), "python", "-m", "pytest"], manager: "uv", environment: "scratch", setupArgs: ["sync", ...(candidate.args.includes("--frozen") ? ["--frozen"] : []), "--no-install-workspace"] };
    }
    fallback.push(`${candidate.manager} marker found but ${candidate.command} is unavailable; falling back`);
  }
  for (const venv of [".venv", "venv"]) {
    const sourceDir = sourceDirs.find((dir) => existsSync(path.join(dir, venv, "bin", "python")));
    if (sourceDir) return { ...base, command: path.join(sourceDir, venv, "bin", "python"), args: ["-m", "pytest"], manager: venv };
  }
  const fallbackPython = commandAvailable("python", env)
    ? "python"
    : commandAvailable("python3", env)
      ? "python3"
      : "python";
  if (fallbackPython === "python3") fallback.push("python is unavailable; using python3");
  return { ...base, command: fallbackPython, args: ["-m", "pytest"], manager: "fallback" };
}

/** Derive only unambiguous regular Python modules; namespace packages fail closed. */
function targetModuleNames(repoRoot, projectRoot, targetAbs, allowNamespaceSubpackages) {
  const roots = [...new Set([projectRoot, repoRoot, path.join(projectRoot, "src"), path.join(repoRoot, "src")])];
  const matches = [];
  for (const root of roots) {
    if (!inside(root, targetAbs)) continue;
    const parts = path.relative(root, targetAbs).split(path.sep);
    if (!parts.every((part) => /^[A-Za-z_]\w*(?:\.py)?$/.test(part)) || !parts.at(-1)?.endsWith(".py")) continue;
    const file = parts.pop();
    const isPackage = (i) => existsSync(path.join(root, ...parts.slice(0, i + 1), "__init__.py"));
    // Strict: every folder is a regular package. Namespace-tolerant (PEP 420): the
    // top-level folder must be a regular package; folders below it may omit __init__.py.
    const ok = allowNamespaceSubpackages ? parts.length > 0 && isPackage(0) : parts.every((_, i) => isPackage(i));
    if (!ok) continue;
    const name = file === "__init__.py" ? parts.join(".") : [...parts, file.slice(0, -3)].join(".");
    if (name) matches.push(name);
  }
  return new Set(matches);
}

/** Absolute module names a test file imports: `import a.b`, `from a.b import c` (a.b and a.b.c). */
function importedModules(source) {
  const text = source.replace(/\\\r?\n/g, " ").replace(/\(([^)]*)\)/g, (_, inner) => inner.replace(/\s+/g, " "));
  const modules = new Set();
  for (const line of text.split(/\r?\n/)) {
    const from = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+(.+)$/.exec(line);
    if (from) {
      modules.add(from[1]);
      for (const item of from[2].split(",")) {
        const name = item.trim().split(/\s+/)[0];
        if (/^[A-Za-z_]\w*$/.test(name)) modules.add(`${from[1]}.${name}`);
      }
      continue;
    }
    const imp = /^\s*import\s+(.+)$/.exec(line);
    if (imp) for (const item of imp[1].split(",")) {
      const name = item.trim().split(/\s+/)[0];
      if (/^[A-Za-z_][\w.]*$/.test(name)) modules.add(name);
    }
  }
  return modules;
}

/**
 * A file can have two valid module names when a `src/` folder is itself a package
 * (`src.domain.x` and `domain.x`). Choose the name the test uses: a name it imports
 * outright, else the one whose top-level package it imports. Still ambiguous: null.
 * checkTargetImport then still requires the chosen name to load the copied file.
 */
function chooseModuleName(candidates, testSource) {
  const imported = importedModules(testSource);
  const exact = candidates.filter((name) => imported.has(name));
  if (exact.length > 0) return exact.length === 1 ? exact[0] : null;
  const roots = new Set([...imported].map((name) => name.split(".")[0]));
  const byRoot = candidates.filter((name) => roots.has(name.split(".")[0]));
  return byRoot.length === 1 ? byRoot[0] : null;
}

function targetModule(repoRoot, projectRoot, targetAbs, testAbs) {
  const strict = targetModuleNames(repoRoot, projectRoot, targetAbs, false);
  if (strict.size > 1) {
    let source;
    try { source = readFileSync(testAbs, "utf8"); } catch { return null; }
    return chooseModuleName([...strict], source);
  }
  if (strict.size === 1) return [...strict][0];
  // Only when no strict name exists. checkTargetImport still requires the import to
  // resolve to the copied file, so a wrong name fails closed instead of proving.
  const tolerant = targetModuleNames(repoRoot, projectRoot, targetAbs, true);
  return tolerant.size === 1 ? [...tolerant][0] : null;
}

function checkTargetImport(plan, moduleName, copiedTarget, timeoutMs) {
  const pytestIndex = plan.args.findIndex((arg, i) => arg === "-m" && plan.args[i + 1] === "pytest");
  const prefix = pytestIndex >= 0 ? plan.args.slice(0, pytestIndex) : plan.args;
  const probe = runCommand(plan, [...prefix, "-c", "import importlib,sys; m=importlib.import_module(sys.argv[1]); print(getattr(m, '__file__', '') or '')", moduleName], timeoutMs);
  let matches = false;
  try {
    const imported = probe.stdout.trim().split(/\r?\n/).at(-1);
    matches = probe.exitCode === 0 && !!imported && realpathSync(imported) === realpathSync(copiedTarget);
  } catch { /* Missing file and namespace imports cannot prove a copied target. */ }
  return { probe, matches };
}

function redactedTail(text) {
  return text.split(/\r?\n/).slice(-40).map((line) =>
    line
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*$/gi, "<redacted:private-key>")
      .replace(/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, "<redacted:anthropic-key>")
      .replace(/\bsk-[A-Za-z0-9]{20,}\b/g, "<redacted:openai-key>")
      .replace(/\bgh[po]_[A-Za-z0-9]{20,}\b/g, "<redacted:github-token>")
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted:aws-access-key>")
      .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted:slack-token>")
      .replace(/\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"']{8,}/gi, "<redacted:credential>")
      .replace(/\bBearer\s+\S+/gi, "Bearer <redacted:credential>")
  );
}

function diagnostic(run, failureClass) {
  return {
    command: [run.command, ...run.args].join(" "),
    cwd: run.displayCwd,
    exit_code: run.exitCode,
    duration_ms: run.durationMs,
    ...(failureClass ? { failure_class: failureClass } : {}),
    stdout_tail: redactedTail(run.stdout),
    stderr_tail: redactedTail(run.stderr),
    ...(run.fallback.length ? { runner_fallback: run.fallback } : {})
  };
}

function diagnosticFailureClass(run, classified, phase) {
  if (run.timedOut) return "timeout";
  if (classified.kind === "collectionError") return "collection_error";
  if (phase === "preflight" && (run.spawnError || classified.kind !== "passed")) return "env_unavailable";
  if (classified.kind !== "passed") return "test_failed";
  return undefined;
}

function runCommand(plan, args, timeoutMs) {
  const started = Date.now();
  const result = spawnSync(plan.command, args, {
    cwd: plan.cwd,
    env: plan.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // A timed-out environment manager may leave compiler children writing to
    // the scratch copy. Isolate its process group so they can be stopped too.
    detached: process.platform !== "win32",
    timeout: timeoutMs
  });
  if (result.error?.code === "ETIMEDOUT" && result.pid && process.platform !== "win32") {
    try { process.kill(-result.pid, "SIGKILL"); } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    command: plan.command,
    args,
    cwd: plan.cwd,
    displayCwd: plan.displayCwd,
    fallback: plan.fallback,
    manager: plan.manager,
    exitCode: result.status ?? null,
    signal: result.signal ?? null,
    timedOut: Boolean(result.error && result.error.code === "ETIMEDOUT"),
    spawnError: result.error?.code ?? null,
    durationMs: Date.now() - started,
    stdout,
    stderr,
    output: `${stdout}\n${stderr}`
  };
}

// ── Reach marker (see python-mutate.py) ────────────────────────────────────────────
// A fresh, empty file for the mutated run, outside the copied project. null when it cannot be
// made: reach is then unknown.
const REACH_ENV = "ORANGEPRO_REACH_FILE";

function createReachFile(parentDir) {
  try {
    const file = path.join(mkdtempSync(path.join(parentDir, "opro-reach-")), "reach.log");
    writeFileSync(file, "");
    return file;
  } catch {
    return null;
  }
}

// A test that empties the environment or fakes the file system can hide the marker; then an
// empty file proves nothing.
function testCanHideReach(testAbs) {
  try {
    const text = readFileSync(testAbs, "utf8");
    return /clear\s*=\s*True|environ\.clear\(|os\.environ\s*=(?!=)|pyfakefs|\bfs\s*[:,)]|delenv\(/.test(text);
  } catch {
    return true;
  }
}

// "ran" | "never_ran" | "unknown"
function readReach(reachFile, testAbs) {
  if (!reachFile) return "unknown";
  try {
    const text = readFileSync(reachFile, "utf8");
    if (text.split("\n").includes("ran")) return "ran";
    if (text !== "") return "unknown";
    return testCanHideReach(testAbs) ? "unknown" : "never_ran";
  } catch {
    return "unknown";
  }
}

function runPytest(plan, nodeid, timeoutMs, collectOnly = false) {
  return runCommand(plan, [...plan.args, "-q", ...(collectOnly ? ["--collect-only"] : []), nodeid, "--tb=short"], timeoutMs);
}

function exactNodeIdPattern(nodeid) {
  const escaped = nodeid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\//g, "[/\\\\]");
  const selectedParamSet = /\[[^\]]+\]$/.test(nodeid);
  return new RegExp(`FAILED\\s+${escaped}${selectedParamSet ? "" : "(?:\\[[^\\]\\n]+\\])?"}(?:\\s|$)`);
}

function isExactPytestNodeId(nodeid) {
  const parts = nodeid.split("::");
  return parts.length >= 2 && /^test[A-Za-z0-9_]*(?:\[.+\])?$/.test(parts[parts.length - 1]);
}

/**
 * pytest prints the code's own stdout, stderr and log records under "Captured ..."
 * section headers. A logged "ERROR ..." or printed "ImportError" there is program
 * output, not a pytest error report, so those sections are removed before looking
 * for collection/setup errors. Everything outside them is kept as is.
 */
function withoutCapturedSections(text) {
  const out = [];
  let captured = false;
  for (const line of text.split("\n")) {
    if (/^-+ Captured (?:stdout|stderr|log)\b.*-+$/.test(line)) { captured = true; continue; }
    if (captured && (/^[=_]{3,}/.test(line) || /^-{3,} .+ -{3,}$/.test(line))) captured = false;
    if (!captured) out.push(line);
  }
  return out.join("\n");
}

/** True when the first reported exception is pytest's own "DID NOT RAISE" from a `pytest.raises` block. */
function didNotRaise(normalized) {
  const first = normalized.match(/(?:^|\n)E\s+([A-Za-z_][A-Za-z0-9_.]*):\s*([^\n]*)/);
  return Boolean(first) && (first[1] === "Failed" || first[1].endsWith(".Failed")) && /^DID NOT RAISE\b/.test(first[2]);
}

/**
 * Exceptions that never count as "the code raised something else": the runner's own outcomes,
 * interrupts, and anything whose name says a wait ran out or was cancelled. A time-out is about how
 * long the machine took, not about what the code does.
 */
const NOT_A_RAISED_EXCEPTION = /^(?:Failed|Skipped|Exit|XFailed|KeyboardInterrupt|SystemExit|GeneratorExit)$|time[_]?out|timed[_]?out|time[_]?limit|too[_]?slow|deadline|cancel/i;

function indentOf(line) {
  return line.length - line.trimStart().length;
}

/**
 * The call that starts at `open` (the index of its `(`): its top-level arguments and the index of its
 * closing bracket. Null if it does not close on this line, or a comment starts inside it.
 */
function callAt(text, open) {
  const args = [];
  let depth = 0;
  let quote = null;
  let start = open + 1;
  for (let at = open; at < text.length; at++) {
    const ch = text[at];
    if (quote) {
      if (ch === "\\") at++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#") return null;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        const last = text.slice(start, at).trim();
        if (last) args.push(last);
        return { args, end: at };
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, at).trim());
      start = at + 1;
    }
  }
  return null;
}

/** `import pytest` at module level, and nothing in the file gives the name `pytest` another meaning. */
function pytestIsPytest(lines) {
  if (!lines.some((line) => /^import\s+pytest\s*(?:#.*)?$/.test(line))) return false;
  return !lines.some((line) => /^\s*(?:import\s+\S+\s+as\s+pytest\b|from\s+\S+\s+import\s+[^#\n]*\bas\s+pytest\b|from\s+\S+\s+import\s+(?:[^#\n]*,\s*)?pytest\b|pytest\s*(?::[^=\n]*)?=(?!=)|(?:async\s+)?def\s+pytest\b|class\s+pytest\b|del\s+pytest\b|global\s+pytest\b)/.test(line));
}

// A plain name, a dotted name, or a tuple of them: evaluating it runs no call.
const PLAIN_EXPECTED = /^\(?\s*[A-Za-z_][A-Za-z0-9_.]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*)*\s*,?\s*\)?$/;
// An argument that runs nothing when it is evaluated: a name, a dotted name, a number, a short plain string, or `name=` one of those.
const PLAIN_ARGUMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?(?:[A-Za-z_][A-Za-z0-9_.]*|-?\d[\d_.]*|'[^'\\]*'|"[^"\\]*")$/;
const TRIPLE_QUOTES = ['"'.repeat(3), "'".repeat(3)];

/**
 * The `pytest.raises` expectation that line `lineNo` (1-based) of the selected test is inside, read from
 * the test file's text. Only two exact shapes are accepted, and everything else is refused (null), so a
 * shape this cannot read for certain is never counted:
 *
 *  - the with form: the line is in the body of `with pytest.raises(...):` or `with pytest.raises(...) as name:`,
 *    where that call is the statement's only context manager, the whole header is on one line and nothing
 *    but a comment follows its colon. The failing line is a body line, never the header.
 *  - the call form: the line is, alone, `pytest.raises(X, callable, plain arguments...)`, where `callable` is
 *    a plain name or a lambda and nothing in the statement runs a call before `pytest.raises` does. The
 *    caller must also see a deeper frame than the test's own (the exception came from inside the callable).
 *
 * Refused outright: a file where `pytest` is not the imported module, a bare `raises`, a conditional or
 * second context manager, the call inside another expression, and any test whose text from its `def` down
 * to the failing line holds a triple-quoted string, a backslash continuation or a tab in its indentation
 * (reading by indentation is only sound without them).
 */
function raisesExpectationAt(source, lineNo, testName) {
  const lines = source.split("\n");
  if (lineNo < 1 || lineNo > lines.length) return null;
  if (!pytestIsPytest(lines)) return null;
  const own = lines[lineNo - 1];
  if (/getfixturevalue/.test(own)) return null;

  // The test function around the line: the nearest `def` above it that is indented less. Its signature
  // may run over several lines; after it, every code line down to the failing line is indented deeper.
  let defAt = -1;
  for (let at = lineNo - 2; at >= 0; at--) {
    const def = /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(lines[at]);
    if (!def || indentOf(lines[at]) >= indentOf(own)) continue;
    if (def[1] !== testName) return null;
    defAt = at;
    break;
  }
  if (defAt < 0) return null;
  const defIndent = indentOf(lines[defAt]);
  for (let at = defAt; at < lineNo; at++) {
    const line = lines[at];
    if (TRIPLE_QUOTES.some((quotes) => line.includes(quotes)) || /\\\s*$/.test(line) || /^\s*\t/.test(line)) return null;
  }
  let depth = 0;
  let signatureEnd = -1;
  for (let at = defAt; at < lineNo - 1 && signatureEnd < 0; at++) {
    const code = lines[at].replace(/#.*$/, "");
    for (const ch of code) {
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
    }
    if (depth === 0 && /:\s*$/.test(code)) signatureEnd = at;
  }
  if (signatureEnd < 0) return null;
  for (let at = signatureEnd + 1; at < lineNo; at++) {
    const line = lines[at];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (indentOf(line) <= defIndent) return null;
  }

  // The call form: the whole statement, alone on the failing line.
  const callLine = /^(\s*)pytest\.raises\(/.exec(own);
  if (callLine) {
    const call = callAt(own, callLine[0].length - 1);
    if (!call || !/^\s*(?:#.*)?$/.test(own.slice(call.end + 1))) return null;
    const [expected, callable, ...rest] = call.args;
    if (!expected || !callable || !PLAIN_EXPECTED.test(expected)) return null;
    if (!(/^lambda\b/.test(callable) || /^[A-Za-z_][A-Za-z0-9_.]*$/.test(callable))) return null;
    // After a lambda the remaining text is its body; otherwise each further argument must be plain.
    if (!/^lambda\b/.test(callable) && !rest.every((arg) => PLAIN_ARGUMENT.test(arg))) return null;
    return { expected, form: "call" };
  }

  // The with form: walk up through the lines indented deeper than the candidate header.
  let limit = indentOf(own);
  for (let at = lineNo - 2; at > signatureEnd; at--) {
    const line = lines[at];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent >= limit) continue;
    limit = indent;
    if (/^\s*(?:async\s+)?def\b/.test(line) || /^\s*class\b/.test(line) || /\blambda\b/.test(line)) return null;
    const header = /^(\s*)with\s+pytest\.raises\(/.exec(line);
    if (!header) continue;
    const call = callAt(line, header[0].length - 1);
    if (!call || call.args.length === 0) return null;
    if (!/^\s*(?:as\s+[A-Za-z_][A-Za-z0-9_]*\s*)?:\s*(?:#.*)?$/.test(line.slice(call.end + 1))) return null;
    return { expected: call.args[0], form: "with" };
  }
  return null;
}

/**
 * Proof rule v7: the selected test failed because an exception other than the one its own
 * `pytest.raises` block expects travelled out of that block. Returns what was expected and what was
 * raised, or null. `testFile` is the test's path as pytest prints it; `source` is that file's text.
 */
function raisedOtherException(normalized, nodeid, source) {
  if (typeof source !== "string") return null;
  const parts = nodeid.split("::");
  const testFile = parts[0].replace(/\\/g, "/");
  const testName = parts[parts.length - 1].replace(/\[.*\]$/, "");
  // The first failure's section: after pytest's FAILURES line and that failure's own header line
  // (underscores around the test's name; a long name leaves a single underscore each side), up to
  // the next failure's header or the next line of equals signs.
  const failures = /(?:^|\n)=+ FAILURES =+\n/.exec(normalized);
  if (!failures) return null;
  const afterFailures = normalized.slice(failures.index + failures[0].length);
  const header = /^_+ [^\n]+ _+\n/.exec(afterFailures);
  if (!header) return null;
  const rest = afterFailures.slice(header[0].length);
  const nextAt = rest.search(/\n(?:_+ [^\n]+ _+|=+ [^\n]+ =+)(?:\n|$)/);
  const whole = nextAt < 0 ? rest : rest.slice(0, nextAt);
  // A chained exception prints one traceback per link. The exception that left the test is the last one.
  const links = whole.split(/\n(?:During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:)\n/);
  const section = links[links.length - 1];
  // pytest's short traceback writes the exception as `E   Name: message` with three spaces; the lines of an
  // assertion's explanation are indented further and are not exception lines.
  const firstE = /(?:^|\n)E {3}([A-Za-z_][A-Za-z0-9_.]*)(?::|\n|$)/.exec(section);
  if (!firstE) return null;
  const raised = firstE[1];
  const shortName = raised.split(".").pop();
  if (NOT_A_RAISED_EXCEPTION.test(raised) || NOT_A_RAISED_EXCEPTION.test(shortName) || shortName === "AssertionError") return null;
  const frame = new RegExp(`(?:^|\\n)([^\\n:]*?):(\\d+): in ${testName}(?:\\n|$)`);
  const upToE = section.slice(0, firstE.index);
  const hit = frame.exec(upToE);
  if (!hit) return null;
  const framePath = hit[1].trim().replace(/\\/g, "/");
  if (!(framePath === testFile || testFile.endsWith(`/${framePath}`) || framePath.endsWith(`/${testFile}`))) return null;
  const expectation = raisesExpectationAt(source, Number(hit[2]), testName);
  if (!expectation) return null;
  // The call form: the exception must come from inside the callable, so a frame deeper than the test's own exists.
  // An error raised while the statement's own arguments were evaluated has the test's frame as its last one.
  if (expectation.form === "call" && !/(?:^|\n)[^\n:]+:\d+: in [^\n]+(?:\n|$)/.test(upToE.slice(hit.index + hit[0].length - 1))) return null;
  return { expected: expectation.expected, raised, form: expectation.form, line: Number(hit[2]) };
}

function classifyPytest(run, nodeid, testSource) {
  if (run.timedOut) return { kind: "otherError", reason: "pytest timed out" };
  if (run.exitCode === 0) return { kind: "passed" };
  const normalized = withoutCapturedSections(run.output.replace(/\r/g, ""));
  const hasErrorSummary = /(^|\n)ERROR(?:S)?(?:\s|$)/.test(normalized) || /(^|\n)ERROR\s+collecting\s+/i.test(normalized) || /(^|\n)ImportError\b|(^|\n)ModuleNotFoundError\b|(^|\n)SyntaxError\b/i.test(normalized);
  if (hasErrorSummary) return { kind: "collectionError", reason: "pytest reported collection/import/setup error" };
  const failedTarget = exactNodeIdPattern(nodeid).test(normalized);
  const exceptionLine = normalized.match(/(?:^|\n)E\s+([A-Za-z_][A-Za-z0-9_.]*):/);
  // `with pytest.raises(X):` is the test's own stated expectation. When the block ends without raising,
  // pytest reports `Failed: DID NOT RAISE <X>`: that expectation failed, exactly as an `assert` would.
  // Any other `Failed:` (pytest.fail, a time-out plugin) is not this and stays an error.
  if (run.exitCode === 1 && failedTarget && didNotRaise(normalized)) return { kind: "assertionFailure", catch: "did_not_raise" };
  if (exceptionLine && exceptionLine[1] !== "AssertionError" && !exceptionLine[1].endsWith(".AssertionError")) {
    // Rule v7: the test said "this raises X" and, inside that same `pytest.raises` block, something
    // else was raised. The test's stated expectation failed, as with DID NOT RAISE.
    const other = run.exitCode === 1 && failedTarget ? raisedOtherException(normalized, nodeid, testSource) : null;
    if (other) return { kind: "assertionFailure", catch: "raised_other_exception", expected: other.expected, raised: other.raised };
    return { kind: "otherError", reason: "pytest failure raised before a trusted assertion mismatch" };
  }
  const assertionLike = /\bAssertionError\b|(^|\n)E\s+assert\s/m.test(normalized);
  if (run.exitCode === 1 && failedTarget && assertionLike) return { kind: "assertionFailure", catch: "assertion" };
  return { kind: "otherError", reason: "pytest failure was not a trusted assertion failure" };
}

/** Only direct literal equality to the named call can constrain an unannotated type. */
function observedOracleType(repoRoot, nodeid, func) {
  const testPath = path.resolve(repoRoot, nodeid.split("::", 1)[0]);
  let source;
  try { source = readFileSync(testPath, "utf8"); } catch { return null; }
  const escaped = func.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const classify = (literal) => {
    const value = literal.trim();
    if (/^(True|False)$/.test(value)) return "bool";
    if (/^(['\"]).*\1$/.test(value)) return "str";
    if (/^(\[\]|\{\}|\(\)|set\(\))$/.test(value)) return "collection";
    if (value === "None") return "optional";
    if (/^-?\d+(?:\.\d+)?$/.test(value)) return "scalar";
    return null;
  };
  const direct = new RegExp(`\\bassert\\s+(?:${escaped}\\s*\\([^\\n]*\\)\\s*==\\s*([^#\\n]+)|([^#\\n]+)\\s*==\\s*${escaped}\\s*\\([^\\n]*\\))`, "g");
  const types = [];
  for (const match of source.matchAll(direct)) {
    const type = classify(match[1] ?? match[2] ?? "");
    if (type) types.push(type);
  }
  return types.length > 0 && types.every((type) => type === types[0]) ? types[0] : null;
}

function mutate(repoRoot, targetRel, func, mode, timeoutMs, oracleType, className) {
  const helper = path.join(here, "python-mutate.py");
  const args = [helper, "--file", path.join(repoRoot, targetRel), "--func", func, "--mode", mode];
  if (oracleType) args.push("--oracle-type", oracleType);
  // The class the symbol names; the helper reads it only when the bare name occurs twice in the file.
  if (className) args.push("--class-name", className);
  const result = spawnSync("python3", args, {
    cwd: repoRoot,
    env: cleanEnv(repoRoot),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs
  });
  if (result.status !== 0 || result.error) return { ok: false, reason: result.error?.message || result.stderr || "mutator failed" };
  try { return JSON.parse(result.stdout || "{}"); } catch { return { ok: false, reason: "mutator produced invalid json" }; }
}

function summarize(run) {
  const line = run.output.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return line ? line.slice(0, 240) : "";
}

function emit(verdict, pretty) { process.stdout.write(JSON.stringify(verdict, null, pretty ? 2 : 0)); }

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); console.error(usage()); process.exit(2); }

  const root = path.resolve(args.root);
  const testPath = args.test.split("::", 1)[0];
  const test = contained(root, testPath);
  const projectRoot = pythonProjectRoot(root, args.test);
  const projectRootRel = path.relative(root, projectRoot).split(path.sep).join("/") || ".";
  const relativeTest = path.relative(projectRoot, test.abs).split(path.sep).join("/") + args.test.slice(testPath.length);
  const target = args.preflight ? null : contained(root, args.target);
  if (!args.preflight && !isExactPytestNodeId(args.test)) {
    emit({ status: "unrunnable", proven: false, category: "mutation_unsupported", reason: "pytest selector must identify exactly one test function", runner: "pytest", project_root: projectRootRel, test: args.test, target: target.rel, func: args.func, mutant: { assertionFailure: false } }, args.json);
    return;
  }

  const tmp = mkdtempSync(path.join(tmpdir(), "opro-python-proof-"));
  const repoRoot = path.join(tmp, "repo");
  try {
    copyRoot(root, repoRoot);
    const copiedProjectRoot = path.resolve(repoRoot, projectRootRel);
    let plan = pythonRunnerPlan(repoRoot, copiedProjectRoot, root, projectRoot, args.pythonRunner.trim());
    // An isolated copy needs to create its own environment before the first test.
    // Cold dependency installation is not the test's 30-second execution limit.
    // An explicit --timeout-ms still caps every phase as the caller requested.
    const preflightTimeoutMs = args.explicitTimeout ? args.timeoutMs : 300000;
    if (plan.setupArgs) {
      const setup = runCommand(plan, plan.setupArgs, preflightTimeoutMs);
      if (setup.exitCode !== 0 || setup.spawnError) {
        const failureClass = setup.timedOut ? "timeout" : "env_unavailable";
        emit({ status: args.preflight ? "environment_unavailable" : "unrunnable", proven: false, category: "environment_unavailable", reason: `environment_unavailable: Python project dependencies could not be prepared (${failureClass})`, runner: "pytest", project_root: projectRootRel, diagnostics: diagnostic(setup, failureClass), mutant: { assertionFailure: false } }, args.json);
        return;
      }
    }
    let preflight = args.skipPreflight ? null : runPytest(plan, relativeTest, preflightTimeoutMs, true);
    // A nested project may have a runtime-only venv, while pytest lives in the
    // workspace dev environment. Retry collection with the root interpreter.
    if (preflight && projectRoot !== root && args.pythonRunner === "auto" && /No module named pytest/.test(preflight.output)) {
      const rootPython = path.join(root, ".venv", "bin", "python");
      if (existsSync(rootPython) && rootPython !== plan.command) {
        plan = { ...plan, command: rootPython, args: ["-m", "pytest"], fallback: [...plan.fallback, "subproject pytest unavailable; using workspace interpreter"] };
        preflight = runPytest(plan, relativeTest, preflightTimeoutMs, true);
      }
    }
    const preflightClass = preflight ? classifyPytest(preflight, relativeTest) : { kind: "passed" };
    if (args.preflight) {
      const available = preflightClass.kind === "passed";
      const preflightFailure = diagnosticFailureClass(preflight, preflightClass, "preflight");
      emit({
        status: available ? "preflight_ok" : "environment_unavailable",
        proven: false,
        ...(available ? {} : { category: preflightFailure === "collection_error" ? "collection_error" : "environment_unavailable" }),
        reason: available ? "Python pytest collection succeeded." : `environment_unavailable: pytest collection failed (${preflightClass.reason ?? "unknown"})`,
        runner: "pytest",
        project_root: projectRootRel,
        diagnostics: diagnostic(preflight, preflightFailure),
        mutant: { assertionFailure: false }
      }, args.json);
      return;
    }
    if (preflightClass.kind !== "passed") {
      const preflightFailure = diagnosticFailureClass(preflight, preflightClass, "preflight");
      const category = preflightFailure === "collection_error" ? "collection_error" : "environment_unavailable";
      emit({ status: "unrunnable", proven: false, category, reason: `${category}: pytest collection failed before proof could run`, runner: "pytest", project_root: projectRootRel, baseline: { exitCode: preflight.exitCode, timedOut: preflight.timedOut, failureSummary: summarize(preflight) }, diagnostics: diagnostic(preflight, preflightFailure), mutant: { assertionFailure: false } }, args.json);
      return;
    }

    const copiedTarget = path.join(repoRoot, target.rel);
    const moduleName = targetModule(repoRoot, copiedProjectRoot, copiedTarget, path.join(copiedProjectRoot, relativeTest.split("::")[0]));
    if (!moduleName) {
      emit({ status: "unrunnable", proven: false, category: "environment_unavailable", reason: "target_not_loaded_from_sandbox: ambiguous or unsupported Python module path", runner: "pytest", project_root: projectRootRel, diagnostics: { command: "module resolution", cwd: projectRoot, exit_code: null, duration_ms: 0, failure_class: "target_not_loaded_from_sandbox", stdout_tail: [], stderr_tail: [] }, mutant: { assertionFailure: false } }, args.json);
      return;
    }
    const imported = checkTargetImport(plan, moduleName, copiedTarget, args.timeoutMs);
    if (!imported.matches) {
      emit({ status: "unrunnable", proven: false, category: "environment_unavailable", reason: "target_not_loaded_from_sandbox: target import did not resolve to the copied source", runner: "pytest", project_root: projectRootRel, diagnostics: diagnostic(imported.probe, "target_not_loaded_from_sandbox"), mutant: { assertionFailure: false } }, args.json);
      return;
    }
    const targetImport = { verified: true, module: moduleName };

    // Baseline and mutant use the exact same command/cwd/env plan after collection.
    const baseline = runPytest(plan, relativeTest, args.timeoutMs);
    const baselineClass = classifyPytest(baseline, relativeTest);
    if (baselineClass.kind !== "passed") {
      emit({ status: "unrunnable", proven: false, reason: "baseline test did not pass", runner: "pytest", timeoutMs: args.timeoutMs, project_root: projectRootRel, baseline: { exitCode: baseline.exitCode, timedOut: baseline.timedOut, failureSummary: summarize(baseline) }, diagnostics: diagnostic(baseline, diagnosticFailureClass(baseline, baselineClass, "baseline")), mutant: { assertionFailure: false } }, args.json);
      return;
    }

    const mutation = mutate(repoRoot, target.rel, args.func, args.mode, args.timeoutMs, observedOracleType(copiedProjectRoot, relativeTest, args.func), typeof args.className === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(args.className) ? args.className : null);
    if (!mutation.ok) {
      emit({ status: "unrunnable", proven: false, category: "mutation_unsupported", reason: `mutation_unsupported: ${mutation.reason}`, runner: "pytest", project_root: projectRootRel, baseline: { exitCode: baseline.exitCode, timedOut: baseline.timedOut }, diagnostics: diagnostic(baseline), mutant: { assertionFailure: false } }, args.json);
      return;
    }

    // The equivalent mode changes nothing, so it carries no marker: its reach is unknown.
    const reachFile = mutation.changed === false ? null : createReachFile(tmp);
    const mutant = runPytest(reachFile ? { ...plan, env: { ...plan.env, [REACH_ENV]: reachFile } } : plan, relativeTest, args.timeoutMs);
    // The test file as the mutant run saw it, for rule v7's reading of `pytest.raises` blocks.
    let mutantTestSource;
    try { mutantTestSource = readFileSync(path.join(copiedProjectRoot, relativeTest.split("::")[0]), "utf8"); } catch { mutantTestSource = undefined; }
    const mutantClass = classifyPytest(mutant, relativeTest, mutantTestSource);
    const proven = mutantClass.kind === "assertionFailure";
    const otherRaised = proven && mutantClass.catch === "raised_other_exception";
    const survived = mutantClass.kind === "passed";
    const reach = survived ? readReach(reachFile, path.join(copiedProjectRoot, relativeTest.split("::")[0])) : undefined;
    emit({
      status: proven ? "proven" : survived ? (reach === "ran" ? "associated_survived" : reach === "never_ran" ? "not_exercised" : "reach_unknown") : "unrunnable",
      proven,
      ...(reach ? { reach } : {}),
      reason: proven ? (otherRaised ? `mutant failed inside the test's pytest.raises block: expected ${mutantClass.expected}, a different exception was raised: ${mutantClass.raised}` : "mutant failed at a trusted pytest assertion") : survived ? (reach === "ran" ? "mutant survived" : reach === "never_ran" ? `not exercised: this test never runs ${args.func}` : `reach unknown: could not check whether this test runs ${args.func}`) : mutant.timedOut ? "the mutated code ran past the time limit" : mutantClass.reason,
      runner: "pytest",
      timeoutMs: args.timeoutMs,
      replacementMode: args.mode,
      project_root: projectRootRel,
      test: args.test,
      target: target.rel,
      func: args.func,
      target_import: targetImport,
      baseline: { exitCode: baseline.exitCode, timedOut: baseline.timedOut },
      mutant: { exitCode: mutant.exitCode, timedOut: mutant.timedOut, assertionFailure: proven, ...(proven && mutantClass.catch ? { catchKind: mutantClass.catch } : {}), ...(otherRaised ? { expected: mutantClass.expected, raised: mutantClass.raised } : {}), failureSummary: proven ? "" : summarize(mutant) },
      mutation: { sentinel: mutation.sentinel, source: mutation.sentinel_source },
      diagnostics: diagnostic(mutant, diagnosticFailureClass(mutant, mutantClass, "mutant"))
    }, args.json);
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Keep the JSON verdict available, but ensure the caller cannot promote
      // proof if the private scratch copy was not safely removed.
      console.error("Python proof scratch cleanup failed; proof is not valid.");
      process.exitCode = 1;
    }
  }
}

main();
