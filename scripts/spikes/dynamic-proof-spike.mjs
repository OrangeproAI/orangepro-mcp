#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pickReportableFailureLine } from "./failure-summary.mjs";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REPLACEMENT_CHARS = 8192;
const MAX_REPLACEMENT_JSON_DEPTH = 24;
const REPLACEMENT_MODES = new Set(["return-json", "promise-json"]);

// ── Reach marker ───────────────────────────────────────────────────────────────────
// A mutant that survives says "the test misses a break" only when the test RAN the changed
// function. The whole-body replacement therefore first appends one line to the file named by
// this environment variable, which is set for the mutated run alone. No global is used, so the
// record survives runner workers (they inherit the environment). `process.getBuiltinModule`
// reaches `fs` in CommonJS and ESM alike, past any module mock. The line never throws: a
// failure leaves the file as it was, which is read as "reach unknown", never as "missed".
const REACH_ENV = "ORANGEPRO_REACH_FILE";
const REACH_RECORD = "ran";
// Every whole-body replacement carries the marker, so a preview shows exactly what a proof runs.
// The switch exists so a test can show that a marker which is not written reads "reach unknown".
const REACH_MARKER_ON = process.env.OPRO_REACH_MARKER !== "off";
const REACH_MARKER_LINES = [
  "// @ts-ignore",
  `try { process.getBuiltinModule("node:fs").appendFileSync(process.env.${REACH_ENV}, "${REACH_RECORD}\\n"); } catch (oproReachError) {}`
];

// A TypeScript file is checked by the compiler in many test runs. The constant a replacement returns need
// not fit the function's declared return type (nothing, a promise of nothing, a type parameter), so in a
// TypeScript file the return line carries the same `// @ts-ignore` the marker does. What runs is unchanged.
const TYPESCRIPT_FILE = /\.(?:ts|tsx|mts|cts)$/i;
function isTypeScriptFile(file) {
  return typeof file === "string" && TYPESCRIPT_FILE.test(file);
}

// The replacement body with the marker ahead of it, one statement per line at `bodyIndent`.
function bodyLines(replacementBody, bodyIndent, marker, typed = false) {
  const lines = marker ? [...REACH_MARKER_LINES] : [];
  if (replacementBody.trim() !== "" || lines.length === 0) {
    if (typed && replacementBody.trim() !== "") lines.push("// @ts-ignore");
    lines.push(replacementBody.trim());
  }
  return lines.map(line => `${bodyIndent}${line}`).join("\n");
}

// A fresh, empty file for one mutated run. null when it cannot be made: reach is then unknown.
function createReachFile(parentDir) {
  try {
    if (typeof process.getBuiltinModule !== "function") {
      return null;
    }
    const dir = mkdtempSync(path.join(parentDir, "opro-reach-"));
    const file = path.join(dir, "reach.log");
    writeFileSync(file, "");
    return file;
  } catch {
    return null;
  }
}

// A test that swaps the whole environment object or the file system out from under the code it
// runs can hide the marker. Then an empty file proves nothing.
function testCanHideReach(testAbs) {
  try {
    const text = readFileSync(testAbs, "utf8");
    return /\bprocess\.env\s*=(?!=)/.test(text) || /["']mock-fs["']/.test(text) || /stubGlobal\(\s*["']process["']/.test(text);
  } catch {
    return true;
  }
}

// "ran" | "never_ran" | "unknown". Only a file this script made, still present, counts.
function readReach(reachFile, testAbs) {
  if (!reachFile) {
    return "unknown";
  }
  try {
    const text = readFileSync(reachFile, "utf8");
    if (text.split("\n").includes(REACH_RECORD)) {
      return "ran";
    }
    if (text !== "") {
      return "unknown";
    }
    return testCanHideReach(testAbs) ? "unknown" : "never_ran";
  } catch {
    return "unknown";
  }
}

function usage() {
  return [
    "Usage: node scripts/spikes/dynamic-proof-spike.mjs --root <repo> --test <rel> --target <rel> --method <name> --replacement <sentinel> [--replacement-mode return-json|promise-json] [--test-env KEY=value] [--runner auto|vitest|jest|mocha] [--vitest-config <rel>] [--jest-config <rel>] [--mocha-bin <path>] [--json] [--link-node-modules]",
    "",
    "Runs a baseline test, mutates the target method body in an isolated copy, reruns the same test, and classifies the result.",
    "--replacement must be inert: either empty or a single return of a JSON literal, e.g. 'return {\"ok\":false};'. Use --replacement-mode promise-json for Promise<T> methods.",
    "--link-node-modules is a trusted-repo speed mode: source files are copied, but node_modules is symlinked and must not be treated as write-isolated.",
    "Bound mutation (a member written `owner.name = function` or `F.prototype.name = function`): pass --bound-file-sha256 <hex> --bound-statement-start <n> --bound-function-start <n> --bound-body-start <n> --bound-body-end <n> (raw-byte offsets, end exclusive) and one --bound-target <owner.name> per name. The function is then changed by its exact position, never by a name search; any disagreement is a named refusal.",
    "Position mutation (every other function with a block body): the same --bound-file-sha256, --bound-statement-start, --bound-function-start, --bound-body-start and --bound-body-end, plus --bound-route position, --bound-name <declared name, or default>, --bound-function-end <n> and --bound-function-sha256 <hex>. OrangePro's own commands always send one of the two bindings; without one, this script falls back to a search by --method, kept only for calling the script directly.",
    "--preview (bound mutation only) prints the diff the mutation would make and stops: no copy, no test run. --test is not needed.",
    "Exact edit inside a bound body: add --bound-edit-start <n> --bound-edit-end <n> --bound-edit-expect-sha256 <hex> --bound-edit-replacement <text>. Without --bound-edit-planned-sha256 only a closed set of token changes is allowed (Math.floor <-> Math.ceil, removing a unary !); --replacement is not needed.",
    "--prepare <empty dir> (bound mutation only) makes the original and the mutated copy under that folder, prints where they are, and runs no test. The caller runs the tests and removes the folder.",
    "Repo test lifecycle hooks and runner binaries are trusted in this spike; use it only for local measurement on trusted checkouts.",
    "This is a spike harness only; it does not write graph edges or product artifacts."
  ].join("\n");
}

const DEFAULT_BUILD_TIMEOUT_MS = 300_000;

// The repository's build, as a JSON list of plain words. Nothing is run through a shell.
function parseBuildArgv(value) {
  if (value === undefined) {
    return null;
  }
  let words;
  try {
    words = JSON.parse(value);
  } catch {
    throw new Error("--build-json must be a JSON list of words");
  }
  if (!Array.isArray(words) || words.length === 0 || !words.every(word => typeof word === "string" && /^[\w@.:=/+-]+$/.test(word))) {
    throw new Error("--build-json must be a JSON list of plain words");
  }
  return words;
}

// Runs the build inside one isolated copy and gives the time it took. A build that does not finish stops the proof with the reason.
function runBuildInCopy(argv, copyRoot, timeoutMs, which) {
  const started = Date.now();
  const result = spawnSync(argv[0], argv.slice(1), { cwd: copyRoot, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, env: process.env });
  const elapsed = Date.now() - started;
  if (result.error && result.error.code === "ETIMEDOUT") {
    throw new Error(`build_timeout: the build (${argv.join(" ")}) ran past its time limit (${Math.round(timeoutMs / 1000)} s) in the ${which} copy and was stopped`);
  }
  if (result.error) {
    throw new Error(`build_failed: the build (${argv.join(" ")}) could not start in the ${which} copy: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").split("\n").map(line => line.trim()).filter(Boolean).slice(-1)[0] ?? "";
    throw new Error(`build_failed: the build (${argv.join(" ")}) exited ${result.status} in the ${which} copy${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  return elapsed;
}

function parseArgs(argv) {
  const args = { json: false, linkNodeModules: false, runner: "auto", replacementMode: "return-json", testEnv: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      args.json = true;
      continue;
    }
    if (arg === "--link-node-modules") {
      args.linkNodeModules = true;
      continue;
    }
    if (arg === "--preview") {
      args.preview = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = argv[i + 1];
    if (value === undefined || (value.startsWith("--") && key !== "replacement")) {
      throw new Error(`Missing value for ${arg}`);
    }
    if (key === "testEnv") {
      args.testEnv.push(value);
      i += 1;
      continue;
    }
    if (key === "boundTarget") {
      (args.boundTarget ??= []).push(value);
      i += 1;
      continue;
    }
    if (key === "boundEditMark") {
      (args.boundEditMark ??= []).push(value);
      i += 1;
      continue;
    }
    args[key] = value;
    i += 1;
  }
  for (const required of ["root", "test", "target", "method", "replacement"]) {
    // A preview and a prepared copy run no test.
    if (required === "test" && (args.preview || args.prepare !== undefined)) {
      continue;
    }
    // An exact edit carries its own replacement bytes.
    if (required === "replacement" && args.boundEditStart !== undefined) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(args, required)) {
      throw new Error(`Missing required --${required.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`);
    }
  }
  if (!["auto", "vitest", "jest", "mocha", "node:test"].includes(args.runner)) {
    throw new Error("--runner must be one of: auto, vitest, jest, mocha, node:test");
  }
  if (!REPLACEMENT_MODES.has(args.replacementMode)) {
    throw new Error("--replacement-mode must be one of: return-json, promise-json");
  }
  return args;
}

function isSecretEnvKey(key) {
  return /TOKEN|SECRET|PASSWORD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|SECRET[_-]?KEY|PASSPHRASE|CREDENTIAL|PIN|AUTH|COOKIE|SESSION/i.test(key);
}

// NODE_OPTIONS is the one --test-env key that can change how the runner Node LAUNCHES, so it
// is not enough to secret-filter it — every flag it carries must be on a fixed known-safe
// allowlist. This closes the hole where `--test-env NODE_OPTIONS=--require=/evil.js` (or
// --loader/--import/--inspect) would ride through the generic secret filter. The check lives
// at THIS spike boundary so a direct caller (not just autoProve) cannot bypass it.
const ALLOWED_NODE_OPTION = /^(?:--experimental-sqlite|--experimental-vm-modules|--no-warnings|--max-old-space-size=\d+)$/;

function assertAllowedNodeOptions(value) {
  const flags = String(value).trim().split(/\s+/).filter(Boolean);
  if (flags.length === 0) {
    throw new Error("--test-env NODE_OPTIONS must not be empty");
  }
  for (const flag of flags) {
    if (!ALLOWED_NODE_OPTION.test(flag)) {
      throw new Error(
        `--test-env NODE_OPTIONS only permits --experimental-sqlite, --experimental-vm-modules, --no-warnings, --max-old-space-size=<n>; rejected: ${redactSecrets(flag)}`
      );
    }
  }
}

function parseTestEnv(entries) {
  const env = {};
  for (const entry of entries ?? []) {
    const index = entry.indexOf("=");
    if (index <= 0) {
      throw new Error("--test-env must be formatted as KEY=value");
    }
    const key = entry.slice(0, index);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid --test-env key: ${key}`);
    }
    if (isSecretEnvKey(key)) {
      throw new Error(`Secret-looking --test-env key is not allowed: ${key}`);
    }
    const value = entry.slice(index + 1);
    if (key === "NODE_OPTIONS") {
      assertAllowedNodeOptions(value);
    }
    env[key] = value;
  }
  return env;
}

function parseTimeoutMs(value) {
  if (value === undefined) {
    return DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error("--timeout-ms must be a positive integer");
  }
  return parsed;
}

function parseSafeReplacement(replacementBody) {
  const trimmed = replacementBody.trim();
  if (trimmed === "") {
    return { expr: null };
  }
  if (trimmed.length > MAX_REPLACEMENT_CHARS) {
    throw new Error(`--replacement is too large; max ${MAX_REPLACEMENT_CHARS} characters`);
  }
  const match = /^return[ \t]+([^\r\n\u2028\u2029]+)$/.exec(trimmed);
  if (!match) {
    throw new Error("--replacement must be an inert sentinel: empty or a single return of a literal value");
  }
  const expr = match[1].replace(/;$/, "").trim();
  if (!expr) {
    throw new Error("--replacement return must include a literal value");
  }
  let parsed;
  try {
    parsed = JSON.parse(expr);
  } catch {
    throw new Error("--replacement must be a single return of a JSON literal; no statements, calls, comments, or trailing code are allowed");
  }
  assertSafeJsonLiteral(parsed);
  return { expr };
}

function buildReplacementBody(replacementBody, mode) {
  const { expr } = parseSafeReplacement(replacementBody);
  if (expr === null) {
    return "";
  }
  if (mode === "return-json") {
    return `return ${expr};`;
  }
  if (mode === "promise-json") {
    return `return Promise.resolve(${expr});`;
  }
  throw new Error("--replacement-mode must be one of: return-json, promise-json");
}

function assertSafeJsonLiteral(value, depth = 0) {
  if (depth > MAX_REPLACEMENT_JSON_DEPTH) {
    throw new Error(`--replacement JSON literal is too deeply nested; max depth ${MAX_REPLACEMENT_JSON_DEPTH}`);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertSafeJsonLiteral(item, depth + 1);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      if (key === "__proto__" || key === "prototype" || key === "constructor") {
        throw new Error("--replacement JSON literal may not include prototype-shaped keys");
      }
      assertSafeJsonLiteral(nested, depth + 1);
    }
  }
}

function resolveInside(root, relOrAbs) {
  const resolved = path.resolve(root, relOrAbs);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes root: ${relOrAbs}`);
  }
  return resolved;
}

// ── M-1: mirror the tsconfig `extends` chain into the sandbox ──────────────────────
// A monorepo package's tsconfig commonly does `extends: "../../tsconfig.json"`. The
// isolated single-package copy loses that parent, so vite/oxc throws "Tsconfig not found"
// and the suite fails to TRANSFORM (0 tests) before any body runs → every baseline red.
// To let the baseline transform we mirror the minimal monorepo subtree: copy the package
// to tmpRoot/mono/<rel(R, package)> and copy each RELATIVE parent config's BYTES to
// tmpRoot/mono/<rel(R, parent)>, where R = the common ancestor. This ONLY changes WHAT is
// present so compilation can succeed; the proof gate (mutation/baseline/mutant/classify)
// is untouched. Parents are copied as bytes (never writably symlinked), so a test that
// writes to a parent path mutates only the disposable sandbox, never the user checkout.
const TSCONFIG_EXTENDS_MAX_DEPTH = 8;
const TSCONFIG_MAX_PARENT_FILES = 16;
const TSCONFIG_MAX_PARENT_UP_LEVELS = 8;
const TSCONFIG_REFERENCE_MAX_DEPTH = 8;
const TSCONFIG_MAX_REFERENCE_FILES = 128;

class TsconfigMirrorAbort extends Error {}

function stripJsonComments(text) {
  let out = "";
  let inString = false;
  let quote = "";
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (ch === "\n") {
        inLine = false;
        out += ch;
      }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
        continue;
      }
      if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLine = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function readTsconfigExtends(configAbs) {
  // Defensive JSONC parse; on any failure treat as no-extends (fail-safe).
  let raw;
  try {
    raw = readFileSync(configAbs, "utf8");
  } catch {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(stripJsonComments(raw));
  } catch {
    return [];
  }
  const ext = parsed?.extends;
  if (typeof ext === "string") {
    return [ext];
  }
  if (Array.isArray(ext)) {
    return ext.filter(entry => typeof entry === "string");
  }
  return [];
}

function isInsideDir(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function resolveExtendsTarget(fromDir, value) {
  // null → bare module (resolved from node_modules, #167); throws → policy violation.
  if (path.isAbsolute(value)) {
    throw new TsconfigMirrorAbort("absolute extends is not mirrored");
  }
  if (!value.startsWith(".")) {
    return null;
  }
  const base = path.resolve(fromDir, value);
  const candidates = value.endsWith(".json") ? [base] : [`${base}.json`];
  const found = candidates.find(candidate => existsSync(candidate) && lstatSync(candidate).isFile());
  if (!found) {
    throw new TsconfigMirrorAbort(`unresolvable extends: ${value}`);
  }
  return found;
}

function assertWithinUpBound(packageRoot, target) {
  const upLevels = path.relative(packageRoot, target).split(path.sep).filter(segment => segment === "..").length;
  if (upLevels > TSCONFIG_MAX_PARENT_UP_LEVELS) {
    throw new TsconfigMirrorAbort("parent config is above the plausible monorepo root");
  }
}

function collectExtendsParents(packageRoot) {
  // Absolute paths of RELATIVE parent configs OUTSIDE the package, following the extends
  // chain (string or TS5+ array). Throws TsconfigMirrorAbort on any policy violation.
  const entry = path.join(packageRoot, "tsconfig.json");
  if (!existsSync(entry)) {
    return [];
  }
  const externalParents = [];
  const visited = new Set();
  const walk = (configAbs, depth) => {
    if (visited.has(configAbs)) {
      return;
    }
    visited.add(configAbs);
    if (depth > TSCONFIG_EXTENDS_MAX_DEPTH) {
      throw new TsconfigMirrorAbort("extends chain is too deep");
    }
    const configDir = path.dirname(configAbs);
    for (const value of readTsconfigExtends(configAbs)) {
      const target = resolveExtendsTarget(configDir, value);
      if (target === null) {
        continue;
      }
      if (!isInsideDir(packageRoot, target)) {
        assertWithinUpBound(packageRoot, target);
        if (!externalParents.includes(target)) {
          externalParents.push(target);
          if (externalParents.length > TSCONFIG_MAX_PARENT_FILES) {
            throw new TsconfigMirrorAbort("too many parent configs");
          }
        }
      }
      walk(target, depth + 1);
    }
  };
  walk(entry, 0);
  return externalParents;
}

function readTsconfigReferences(configAbs) {
  const refs = readTsconfigObject(configAbs)?.references;
  if (!Array.isArray(refs)) {
    return [];
  }
  return refs
    .map(ref => (ref && typeof ref === "object" && typeof ref.path === "string" ? ref.path : null))
    .filter(Boolean);
}

function resolveProjectReferenceTarget(fromDir, value) {
  if (path.isAbsolute(value)) {
    throw new TsconfigMirrorAbort("absolute project reference is not mirrored");
  }
  if (!value.startsWith(".")) {
    return null;
  }
  const base = path.resolve(fromDir, value);
  const candidates = value.endsWith(".json")
    ? [base]
    : [path.join(base, "tsconfig.json"), `${base}.json`];
  const found = candidates.find(candidate => existsSync(candidate) && lstatSync(candidate).isFile());
  if (!found) {
    throw new TsconfigMirrorAbort(`unresolvable project reference: ${value}`);
  }
  return found;
}

function collectProjectReferenceMetadata(packageRoot, workspaceRoot) {
  // Vite/OXC may load tsconfig project references while transforming setup files. Even when a
  // referenced workspace package is type-only or copied as built output, its tsconfig/package
  // metadata must exist at the mirrored relative path. Copy metadata only; never source/runtime bytes.
  const entry = path.join(packageRoot, "tsconfig.json");
  if (!existsSync(entry)) {
    return [];
  }
  const files = [];
  const visited = new Set();
  const addFile = file => {
    if (isInsideDir(packageRoot, file)) {
      return;
    }
    assertWithinUpBound(packageRoot, file);
    if (!isInsideDir(workspaceRoot, file)) {
      throw new TsconfigMirrorAbort("project reference escapes the workspace root");
    }
    if (!files.includes(file)) {
      files.push(file);
      if (files.length > TSCONFIG_MAX_REFERENCE_FILES) {
        throw new TsconfigMirrorAbort("too many project reference metadata files");
      }
    }
  };
  const walk = (configAbs, depth) => {
    if (visited.has(configAbs)) {
      return;
    }
    visited.add(configAbs);
    if (depth > TSCONFIG_REFERENCE_MAX_DEPTH) {
      throw new TsconfigMirrorAbort("project reference chain is too deep");
    }
    for (const value of readTsconfigReferences(configAbs)) {
      const target = resolveProjectReferenceTarget(path.dirname(configAbs), value);
      if (target === null) {
        continue;
      }
      addFile(target);
      const pkg = path.join(path.dirname(target), "package.json");
      if (existsSync(pkg) && lstatSync(pkg).isFile()) {
        addFile(pkg);
      }
      walk(target, depth + 1);
    }
  };
  walk(entry, 0);
  return files;
}

function commonAncestorDir(absPaths) {
  const splitPaths = absPaths.map(p => p.split(path.sep));
  const first = splitPaths[0];
  let end = first.length;
  for (const segments of splitPaths.slice(1)) {
    end = Math.min(end, segments.length);
    for (let i = 0; i < end; i += 1) {
      if (segments[i] !== first[i]) {
        end = i;
        break;
      }
    }
  }
  const ancestor = first.slice(0, end).join(path.sep);
  return ancestor === "" ? path.sep : ancestor;
}

// ── M-2: honor tsconfig `paths` — copy the aliased sibling SOURCE + inject the runner alias ──────
// A monorepo package commonly imports a sibling package's SOURCE via a tsconfig `paths` alias
// (e.g. "@b/*": ["../b/src/*"]). esbuild/vitest/jest do NOT honor tsconfig `paths`, so in the
// isolated single-package copy the aliased import doesn't resolve → baseline red. M-2 (1) COPIES
// the referenced sibling source (bytes, into the disposable sandbox mono tree — never a writable
// symlink into the user checkout) and (2) injects the mapping into the runner resolver
// (Vitest `resolve.alias` / Jest `moduleNameMapper`) via a generated, MERGED config. This ONLY
// changes what is present + how imports resolve; the proof gate (mutation/baseline/mutant/classify)
// is untouched. Any policy violation → TsconfigMirrorAbort → mirror nothing → honest unrunnable.
const TSCONFIG_MAX_PATH_ENTRIES = 64;
const TSCONFIG_MAX_ALIAS_FILES = 5000;
const TSCONFIG_MAX_ALIAS_BYTES = 64 * 1024 * 1024;
const MIRROR_SKIP_DIRS = new Set(["node_modules", ".git", ".orangepro"]);
const GENERATED_VITEST_CONFIG = ".opro-dynamic-proof-vitest.config.mjs";
const GENERATED_JEST_CONFIG = ".opro-dynamic-proof-jest.config.cjs";
const GENERATED_MOCHA_TSCONFIG = ".opro-dynamic-proof-mocha.tsconfig.json";

function readTsconfigObject(configAbs) {
  // Defensive JSONC parse of a whole tsconfig; on any failure return null (fail-safe → no paths).
  let raw;
  try {
    raw = readFileSync(configAbs, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(stripJsonComments(raw));
  } catch {
    return null;
  }
}

function resolvePathAliasTarget(packageRoot, baseUrl, key, rawTarget) {
  // Resolve a tsconfig `paths` target (relative to baseUrl). Returns null for in-package /
  // node_modules-backed targets (out of M-2 scope). Throws TsconfigMirrorAbort for an external
  // target that can't be resolved on disk or sits above the plausible monorepo root.
  const starIndex = rawTarget.indexOf("*");
  const prefix = starIndex === -1 ? rawTarget : rawTarget.slice(0, starIndex);
  const absTarget = path.resolve(baseUrl, prefix);
  if (absTarget.split(path.sep).includes("node_modules")) {
    return null;
  }
  if (absTarget === packageRoot || isInsideDir(packageRoot, absTarget)) {
    return null;
  }
  assertWithinUpBound(packageRoot, absTarget);
  if (!existsSync(absTarget)) {
    throw new TsconfigMirrorAbort(`unresolvable path alias target: ${key}`);
  }
  return { key, star: starIndex !== -1, absTarget, isFile: lstatSync(absTarget).isFile() };
}

function collectPathAliases(packageRoot) {
  // Walk the same extends chain (package first, then parents) and collect the RELATIVE `paths`
  // targets that resolve to sibling SOURCE OUTSIDE the package. The package's own mapping wins over
  // a parent's for the same key. Throws TsconfigMirrorAbort on any policy violation → mirror nothing.
  const entry = path.join(packageRoot, "tsconfig.json");
  if (!existsSync(entry)) {
    return [];
  }
  const collected = [];
  const seenKeys = new Set();
  const visited = new Set();
  const walk = (configAbs, depth) => {
    if (visited.has(configAbs)) {
      return;
    }
    visited.add(configAbs);
    if (depth > TSCONFIG_EXTENDS_MAX_DEPTH) {
      throw new TsconfigMirrorAbort("extends chain is too deep");
    }
    const configDir = path.dirname(configAbs);
    const compilerOptions = readTsconfigObject(configAbs)?.compilerOptions ?? {};
    const baseUrl = typeof compilerOptions.baseUrl === "string"
      ? path.resolve(configDir, compilerOptions.baseUrl)
      : configDir;
    const paths = compilerOptions.paths;
    if (paths && typeof paths === "object") {
      for (const [key, targets] of Object.entries(paths)) {
        if (seenKeys.has(key) || !Array.isArray(targets)) {
          continue;
        }
        for (const rawTarget of targets) {
          if (typeof rawTarget !== "string") {
            continue;
          }
          const info = resolvePathAliasTarget(packageRoot, baseUrl, key, rawTarget);
          if (info === null) {
            continue;
          }
          seenKeys.add(key);
          collected.push(info);
          if (collected.length > TSCONFIG_MAX_PATH_ENTRIES) {
            throw new TsconfigMirrorAbort("too many path aliases");
          }
          break;
        }
      }
    }
    for (const value of readTsconfigExtends(configAbs)) {
      const target = resolveExtendsTarget(configDir, value);
      if (target !== null) {
        walk(target, depth + 1);
      }
    }
  };
  walk(entry, 0);
  return collected;
}

function assertAliasBudget(aliases) {
  // Pre-scan the unique alias target dirs and abort BEFORE any copy if they exceed the file/byte
  // caps, so an over-cap alias mirrors nothing (never a half-copied sandbox).
  const seen = new Set();
  let files = 0;
  let bytes = 0;
  const visit = source => {
    const stat = lstatSync(source);
    if (stat.isSymbolicLink()) {
      return;
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(source)) {
        if (!MIRROR_SKIP_DIRS.has(name)) {
          visit(path.join(source, name));
        }
      }
      return;
    }
    if (stat.isFile()) {
      files += 1;
      bytes += stat.size;
      if (files > TSCONFIG_MAX_ALIAS_FILES) {
        throw new TsconfigMirrorAbort("aliased source has too many files");
      }
      if (bytes > TSCONFIG_MAX_ALIAS_BYTES) {
        throw new TsconfigMirrorAbort("aliased source is too large");
      }
    }
  };
  for (const alias of aliases) {
    if (!seen.has(alias.absTarget)) {
      seen.add(alias.absTarget);
      visit(alias.absTarget);
    }
  }
}

function copyAliasTarget(absTarget, dest, isFile) {
  mkdirSync(path.dirname(dest), { recursive: true });
  if (isFile) {
    writeFileSync(dest, readFileSync(absTarget));
    return;
  }
  cpSync(absTarget, dest, {
    recursive: true,
    filter(source) {
      if (lstatSync(source).isSymbolicLink()) {
        return false;
      }
      return !MIRROR_SKIP_DIRS.has(path.basename(source));
    }
  });
}

function copyRuntimeAliasTarget(absTarget, dest, isFile) {
  const isRuntimeFile = file => /\.(?:js|jsx|mjs|cjs|json)$/.test(file);
  mkdirSync(path.dirname(dest), { recursive: true });
  if (isFile) {
    if (isRuntimeFile(absTarget)) {
      writeFileSync(dest, readFileSync(absTarget));
    }
    return;
  }
  cpSync(absTarget, dest, {
    recursive: true,
    filter(source) {
      if (lstatSync(source).isSymbolicLink()) {
        return false;
      }
      const name = path.basename(source);
      if (MIRROR_SKIP_DIRS.has(name)) {
        return false;
      }
      if (lstatSync(source).isDirectory()) {
        return true;
      }
      return isRuntimeFile(source);
    }
  });
}

// A failed copy (e.g. ENOSPC) must not leave a partial multi-GB sandbox behind:
// remove this copy's temp dir before rethrowing.
function copyFixtureRoot(root, label, options) {
  const tmpRoot = mkdtempSync(path.join(options.parentDir ?? tmpdir(), `opro-dynamic-proof-${label}-`));
  try {
    return populateFixtureRoot(tmpRoot, root, options);
  } catch (error) {
    rmSync(tmpRoot, { recursive: true, force: true });
    throw error;
  }
}

// Directories that are never JS test inputs but can be very large when the analyzed
// root is a polyglot repo: Python environments and caches, and Rust build output
// (`target/` next to a Cargo.toml). Copying them made each sandbox several GB.
const NON_JS_HEAVY_DIRS = new Set([".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox"]);
function isNonJsHeavyDir(source, name) {
  if (!NON_JS_HEAVY_DIRS.has(name) && name !== "target") {
    return false;
  }
  if (!lstatSync(source).isDirectory()) {
    return false;
  }
  return name !== "target" || existsSync(path.join(path.dirname(source), "Cargo.toml"));
}

function populateFixtureRoot(tmpRoot, root, { linkNodeModules, workspaceRoot }) {
  const monoRoot = path.join(tmpRoot, "mono");
  // On any policy violation, mirror nothing → package lands alone at tmpRoot/mono with its
  // dangling extends / unresolved alias → baseline fails to transform/resolve → honest
  // tsconfig_missing / unrunnable (M-4). Extends (M-1) and paths (M-2) share one fail-safe.
  let parents = [];
  let aliases = [];
  try {
    parents = collectExtendsParents(root);
    aliases = collectPathAliases(root);
    assertAliasBudget(aliases);
  } catch (error) {
    if (!(error instanceof TsconfigMirrorAbort)) {
      throw error;
    }
    parents = [];
    aliases = [];
  }
  // M-3 (aspect 2): discover the sibling workspace-dep closure + package-local runner config helpers, each
  // under its OWN fail-safe (a workspace policy violation mirrors no siblings/helpers → honest unrunnable,
  // without discarding the M-1/M-2 tsconfig extends/paths mirror). Sibling enumeration is skipped unless the
  // target declares at least one dep, so single-package / dep-less packages pay nothing.
  let siblingPlans = [];
  try {
    if (workspaceRoot && workspaceRoot !== root && workspaceDepNames(readPackageJson(root), true).length > 0) {
      const members = enumerateWorkspaceMembers(workspaceRoot);
      // planSiblingCopy returns null for a type-only sibling (skipped, not aborted) — drop those.
      siblingPlans = collectWorkspaceSiblings(root, members)
        .map(sibling => planSiblingCopy(sibling.name, sibling.root))
        .filter(Boolean);
      assertSiblingBudget(siblingPlans);
    }
  } catch (error) {
    if (!(error instanceof WorkspaceMirrorAbort)) {
      throw error;
    }
    siblingPlans = [];
  }
  // §4a config-helper collection is INDEPENDENT of sibling resolution (Codex #182): an unresolved/over-cap
  // workspace SIBLING must not suppress a package-local runner config's workspace-root helper, and vice
  // versa. Each fails closed to its own empty mirror with its own reason.
  let configHelpers = [];
  try {
    configHelpers = collectConfigHelpers(root, workspaceRoot ?? root);
  } catch (error) {
    if (!(error instanceof WorkspaceMirrorAbort)) {
      throw error;
    }
    configHelpers = [];
  }
  // TypeScript project references are config metadata, not runtime evidence. Keep them under their own
  // fail-safe so a bad reference cannot discard working sibling/config-helper mirrors.
  let projectReferenceFiles = [];
  try {
    projectReferenceFiles = collectProjectReferenceMetadata(root, workspaceRoot ?? root);
  } catch (error) {
    if (!(error instanceof TsconfigMirrorAbort)) {
      throw error;
    }
    projectReferenceFiles = [];
  }
  // M-3: fold the detected workspace root (+ sibling roots + config-helper/reference paths) into the common ancestor
  // so each is materialized at its own tmpRoot/mono/<rel(R, path)> position ABOVE the package copy
  // (workspaceRoot is an ancestor of root, so this only ever pulls R up; for single-package repos
  // workspaceRoot === root and there are no siblings/helpers → no change).
  const ancestor = commonAncestorDir([
    root,
    ...parents,
    ...aliases.map(alias => alias.absTarget),
    ...siblingPlans.map(plan => plan.siblingRoot),
    ...configHelpers,
    ...projectReferenceFiles,
    workspaceRoot ?? root
  ]);
  const repoRoot = path.join(monoRoot, path.relative(ancestor, root));
  mkdirSync(path.dirname(repoRoot), { recursive: true });
  cpSync(root, repoRoot, {
    recursive: true,
    filter(source) {
      const name = path.basename(source);
      if (source !== root && lstatSync(source).isSymbolicLink()) {
        return false;
      }
      if (source !== root && isNonJsHeavyDir(source, name)) {
        return false;
      }
      return name !== "node_modules" && name !== ".git" && name !== ".orangepro";
    }
  });
  for (const parent of parents) {
    const dest = path.join(monoRoot, path.relative(ancestor, parent));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(parent));
  }
  for (const file of projectReferenceFiles) {
    const dest = path.join(monoRoot, path.relative(ancestor, file));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(file));
  }
  // M-2: copy each unique aliased sibling target as bytes and map its key → sandbox location.
  const copiedTargets = new Map();
  const aliasEntries = [];
  const siblingNames = new Set(siblingPlans.map(plan => plan.name));
  const aliasPackageName = key => {
    const clean = String(key ?? "").replace(/\/\*$/, "");
    if (clean.startsWith("@")) {
      const parts = clean.split("/");
      return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
    }
    return clean.split("/", 1)[0] ?? clean;
  };
  for (const alias of aliases) {
    if (siblingNames.has(aliasPackageName(alias.key))) {
      continue;
    }
    let replacement = copiedTargets.get(alias.absTarget);
    if (replacement === undefined) {
      replacement = path.join(monoRoot, path.relative(ancestor, alias.absTarget));
      copyAliasTarget(alias.absTarget, replacement, alias.isFile);
      copiedTargets.set(alias.absTarget, replacement);
    }
    aliasEntries.push({ key: alias.key, star: alias.star, replacement });
  }
  // M-3 (aspect 2): copy each sibling's built output / source as bytes into its mirrored mono position and
  // inject the package-name resolver aliases. Order matters: the bare entry (exact) and each `exports`
  // subpath (exact) precede the catch-all star so `@pkg` and `@pkg/known` hit the copied file while
  // `@pkg/deep` still resolves relative to the copied root. Injected via the same aliasEntries the M-2
  // resolver consumes, so the COPY wins over the read-only workspace-root node_modules link.
  for (const plan of siblingPlans) {
    const destRoot = path.join(monoRoot, path.relative(ancestor, plan.siblingRoot));
    copyAliasTarget(path.join(plan.siblingRoot, "package.json"), path.join(destRoot, "package.json"), true);
    if (plan.isSource) {
      const tsconfig = path.join(plan.siblingRoot, "tsconfig.json");
      if (existsSync(tsconfig)) {
        copyAliasTarget(tsconfig, path.join(destRoot, "tsconfig.json"), true);
      }
    }
    for (const segment of plan.segments) {
      const source = path.join(plan.siblingRoot, segment);
      if (existsSync(source)) {
        const isFile = lstatSync(source).isFile();
        if (plan.runtimeOnly) {
          copyRuntimeAliasTarget(source, path.join(destRoot, segment), isFile);
        } else {
          copyAliasTarget(source, path.join(destRoot, segment), isFile);
        }
      }
    }
    aliasEntries.push({ key: plan.name, star: false, replacement: path.join(destRoot, plan.entryRel) });
    for (const sub of plan.subpathAliases) {
      aliasEntries.push({ key: `${plan.name}/${sub.subpath}`, star: false, replacement: path.join(destRoot, sub.targetRel) });
    }
    aliasEntries.push({ key: `${plan.name}/*`, star: true, replacement: destRoot });
  }
  // M-3 (aspect 2, §4a): copy the bounded RELATIVE config-helper closure as bytes into the same mirrored
  // positions so a package-local runner config that requires a workspace-root helper loads (never a symlink).
  for (const helper of configHelpers) {
    const dest = path.join(monoRoot, path.relative(ancestor, helper));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(helper));
  }
  const sourceNodeModules = path.join(root, "node_modules");
  if (linkNodeModules && existsSync(sourceNodeModules)) {
    symlinkSync(sourceNodeModules, path.join(repoRoot, "node_modules"), "dir");
  }
  // M-3: additionally link the WORKSPACE-ROOT node_modules at its own ancestor position so a HOISTED
  // runner + deps resolve by walking up from the package copy. Same read-only dependency-cache trust
  // class as the package-local link above (#167): symlinked, not write-isolated. No sibling SOURCE is
  // copied — only the dependency cache is exposed at an ancestor directory.
  if (linkNodeModules && workspaceRoot && workspaceRoot !== root) {
    const workspaceNodeModules = path.join(workspaceRoot, "node_modules");
    if (existsSync(workspaceNodeModules)) {
      const workspaceRootDest = path.join(monoRoot, path.relative(ancestor, workspaceRoot));
      mkdirSync(workspaceRootDest, { recursive: true });
      const destNodeModules = path.join(workspaceRootDest, "node_modules");
      if (!existsSync(destNodeModules)) {
        symlinkSync(workspaceNodeModules, destNodeModules, "dir");
      }
    }
  }
  return { tmpRoot, repoRoot, monoRoot, aliases: aliasEntries };
}

function findMatchingBrace(source, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  throw new Error("Could not find closing brace for target method");
}

// `shownPath` is the path a message names: the caller's own, never this run's temp copy.
function mutateMethod(targetAbs, method, replacementBody, marker = REACH_MARKER_ON, shownPath = targetAbs) {
  const source = readFileSync(targetAbs, "utf8");
  const escaped = method.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Class methods + function declarations: `<name>(params)[: ret] {`.
  const methodRe = new RegExp(`((?:async\\s+)?${escaped}\\s*(?:<[^\\n\\{]+>)?\\s*\\([^)]*\\)\\s*(?::\\s*[^\\{]+)?\\s*)\\{`, "gm");
  // Name-bound block functions the methodRe cannot see (there is `= …` between name and `(`):
  //   arrow-const block      — `export const foo = (c) => { … }`
  //   function expression    — `const foo = function (c) { … }` (anonymous)
  // A NAMED function expression whose inner name matches (`const foo = function foo(c) { … }`) is safely
  // REFUSED as ambiguous: methodRe ALSO matches the inner `foo(c) {`, so the union yields 2 candidates →
  // "Ambiguous method" → unrunnable. Conservative fail-safe, never a false proof.
  // GUARDRAIL 2: the alternation requires EITHER `=>` OR `function` — a bare `const foo = 5;` never matches.
  const freeFnRe = new RegExp(
    `(^|\\n)([ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::\\s*[^=\\n]+)?\\s*=\\s*(?:(?:async\\s+)?(?:<[^(\\n{]+>\\s*)?\\([^)]*\\)\\s*(?::\\s*[^={]+)?\\s*=>\\s*|(?:async\\s+)?function\\s*(?:${escaped})?\\s*(?:<[^(\\n{]+>\\s*)?\\([^)]*\\)\\s*(?::\\s*[^={]+)?\\s*)\\{)`,
    "gm"
  );
  // UNION both forms, normalized to { index (declaration start), text (ends at the opening `{`) }, then the
  // SAME ambiguity guard across forms. GUARDRAIL 1: the freeFnRe candidate starts at const/let/var, NOT the
  // captured line separator (group 1), so the indent logic below sees the same slice shape as methodRe.
  const candidates = [
    ...[...source.matchAll(methodRe)].map(m => ({ index: m.index, text: m[0] })),
    ...[...source.matchAll(freeFnRe)].map(m => ({ index: m.index + m[1].length, text: m[2] }))
  ];
  if (candidates.length > 1) {
    throw new Error(`Ambiguous method ${method} in ${shownPath}: ${candidates.length} matches`);
  }
  const candidate = candidates[0];
  if (!candidate || candidate.index === undefined) {
    throw new Error(`Could not find method ${method} in ${shownPath}`);
  }
  const openBraceIndex = candidate.index + candidate.text.length - 1;
  const closeBraceIndex = findMatchingBrace(source, openBraceIndex);
  const indentMatch = source.slice(0, candidate.index).match(/(^|\n)([ \t]*)[^\n]*$/);
  const indent = indentMatch?.[2] ?? "";
  const bodyIndent = `${indent}  `;
  const replacement = `{\n${bodyLines(replacementBody, bodyIndent, marker, isTypeScriptFile(shownPath) || isTypeScriptFile(targetAbs))}\n${indent}}`;
  const mutated = `${source.slice(0, openBraceIndex)}${replacement}${source.slice(closeBraceIndex + 1)}`;
  writeFileSync(targetAbs, mutated);
}

// ── Bound mutation ─────────────────────────────────────────────────────────────────
// A member written `owner.name = function …` or `F.prototype.name = function …` is changed by its exact
// position, never by the name search above: the search cannot see an unnamed member and can match a
// different function of the same name. The caller re-parses the file and passes the binding (file hash,
// raw-byte offsets, the names written before the function). This script holds no parser, so it repeats
// the checks it can make on raw bytes and refuses, by name, on any disagreement. A refusal is final:
// nothing here falls back to the name search.
class BoundRefusal extends Error {
  constructor(code, detail) {
    super(`bound mutation refused (${code}): ${detail}`);
    this.code = code;
  }
}

const JS_IDENTIFIER = "[\\p{ID_Start}$_][\\p{ID_Continue}$\\u200c\\u200d]*";
// `<owner>.<property>` or `<F>.prototype.<property>`: the only two shapes that reach this path.
const BOUND_TARGET_RE = new RegExp(`^${JS_IDENTIFIER}(?:\\.prototype)?\\.${JS_IDENTIFIER}$`, "u");
const BOUND_ARG_KEYS = ["boundFileSha256", "boundStatementStart", "boundFunctionStart", "boundBodyStart", "boundBodyEnd", "boundTarget", "boundRoute", "boundName", "boundFunctionEnd", "boundFunctionSha256"];
// The two exact-position routes. `bound`: a member written `owner.name = function` / `F.prototype.name = function`,
// checked against the names written before it. `position`: every other function with a block body (a declaration,
// a const function, a class or object-literal method, `name: function`, an unnamed default), checked against its
// own bytes and the name it is declared under. Neither ever falls back to the name search.
const BOUND_ROUTES = new Set(["bound", "position"]);
// The name a position-routed function is declared under. `default` stands for an unnamed default export.
const POSITION_NAME_RE = /^[\p{ID_Start}$_#][\p{ID_Continue}$\u200c\u200d]*$/u;
const BOUND_EDIT_KEYS = ["boundEditStart", "boundEditEnd", "boundEditExpectSha256", "boundEditReplacement", "boundEditReplacementHex", "boundEditPlannedSha256"];
// The only edits allowed inside a bound body: the bytes found and the bytes written, as a pair. `word` edits
// must start and end on a name boundary; the caller has already checked with a parser that the span is one
// node of the right kind, and these checks repeat what can be seen in the bytes alone.
const BOUND_EDIT_TOKENS = [
  { original: "Math.floor", replacement: "Math.ceil", word: true },
  { original: "Math.ceil", replacement: "Math.floor", word: true },
  { original: "!", replacement: "", word: false }
];
const ASCII_WHITESPACE_BYTES = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]);
const DIFF_CONTEXT_LINES = 3;

function isNameByte(byte) {
  return byte !== undefined && (/[A-Za-z0-9_$]/.test(String.fromCharCode(byte)) || byte > 0x7f);
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// null → no --bound-* argument was given: the name search runs, exactly as before.
function parseBinding(args) {
  if (!BOUND_ARG_KEYS.some(key => args[key] !== undefined)) {
    return null;
  }
  const offset = key => (/^(?:0|[1-9]\d*)$/.test(String(args[key] ?? "")) ? Number(args[key]) : Number.NaN);
  const binding = {
    fileSha256: String(args.boundFileSha256 ?? ""),
    statementStart: offset("boundStatementStart"),
    functionStart: offset("boundFunctionStart"),
    bodyStart: offset("boundBodyStart"),
    bodyEnd: offset("boundBodyEnd"),
    targets: args.boundTarget ?? [],
    route: args.boundRoute ?? "bound"
  };
  if (!BOUND_ROUTES.has(binding.route)) {
    throw new BoundRefusal("invalid_binding", "--bound-route must be bound or position");
  }
  if (!/^[0-9a-f]{64}$/.test(binding.fileSha256)) {
    throw new BoundRefusal("invalid_binding", "--bound-file-sha256 must be a sha256 in lowercase hex");
  }
  if (![binding.statementStart, binding.functionStart, binding.bodyStart, binding.bodyEnd].every(Number.isSafeInteger)) {
    throw new BoundRefusal("invalid_binding", "--bound-statement-start, --bound-function-start, --bound-body-start and --bound-body-end must all be given as non-negative integers");
  }
  if (binding.route === "position") {
    binding.name = String(args.boundName ?? "");
    binding.functionEnd = offset("boundFunctionEnd");
    binding.functionSha256 = String(args.boundFunctionSha256 ?? "");
    if (binding.targets.length > 0) {
      throw new BoundRefusal("invalid_binding", "--bound-target belongs to the bound route; a position binding names its function with --bound-name");
    }
    if (!POSITION_NAME_RE.test(binding.name)) {
      throw new BoundRefusal("invalid_binding", "--bound-name must be the name the function is declared under (or default for an unnamed default export)");
    }
    if (!Number.isSafeInteger(binding.functionEnd) || !/^[0-9a-f]{64}$/.test(binding.functionSha256)) {
      throw new BoundRefusal("invalid_binding", "a position binding needs --bound-function-end (a non-negative integer) and --bound-function-sha256 (lowercase hex)");
    }
  } else if (binding.targets.length === 0 || binding.targets.some(target => !BOUND_TARGET_RE.test(target))) {
    throw new BoundRefusal("invalid_binding", "at least one --bound-target is required, each written owner.property or Owner.prototype.property");
  }
  if (BOUND_EDIT_KEYS.some(key => args[key] !== undefined)) {
    const edit = {
      start: offset("boundEditStart"),
      end: offset("boundEditEnd"),
      expectSha256: String(args.boundEditExpectSha256 ?? ""),
      replacement: args.boundEditReplacement
    };
    // A planned edit: any replacement text (given in hex, so it can start with dashes or hold any byte), allowed
    // only when the file it produces has exactly the hash the caller planned and checked with a parser.
    if (args.boundEditPlannedSha256 !== undefined || args.boundEditReplacementHex !== undefined) {
      const hex = String(args.boundEditReplacementHex ?? "");
      const planned = String(args.boundEditPlannedSha256 ?? "");
      if (args.boundEditReplacement !== undefined || !/^(?:[0-9a-f]{2})*$/.test(hex === "-" ? "" : hex) || !/^[0-9a-f]{64}$/.test(planned)) {
        throw new BoundRefusal("invalid_binding", "a planned edit needs --bound-edit-replacement-hex (lowercase hex, or - for nothing) and --bound-edit-planned-sha256 (lowercase hex), and no --bound-edit-replacement");
      }
      edit.replacement = Buffer.from(hex === "-" ? "" : hex, "hex").toString("utf8");
      edit.replacementBytes = Buffer.from(hex === "-" ? "" : hex, "hex");
      edit.plannedSha256 = planned;
    }
    if (![edit.start, edit.end].every(Number.isSafeInteger) || !/^[0-9a-f]{64}$/.test(edit.expectSha256) || typeof edit.replacement !== "string") {
      throw new BoundRefusal("invalid_binding", "an exact edit needs --bound-edit-start, --bound-edit-end (non-negative integers), --bound-edit-expect-sha256 (lowercase hex) and --bound-edit-replacement");
    }
    binding.edit = edit;
    // Run marks for an exact edit: `<name>@<byte of the opening brace of a function body>`. `edited` is the
    // function the edit lies in; `target` is the public function the proof is asked for. Each records that
    // its function ran during the faulty run; neither changes what the function does.
    const marks = [];
    for (const raw of args.boundEditMark ?? []) {
      // `@<byte>`: the opening brace of a function body (the mark goes first in the body).
      // `@<byte>:before`: the first byte of a statement in a block (the mark goes right before it), so the
      // mark says the test reached the edited statement itself, not only the function around it.
      const match = /^(edited|target)@(0|[1-9]\d*)(:before)?$/.exec(String(raw));
      if (!match || marks.some(mark => mark.name === match[1])) {
        throw new BoundRefusal("invalid_binding", "--bound-edit-mark must be edited@<byte>[:before] or target@<byte>, each at most once");
      }
      marks.push({ name: match[1], offset: Number(match[2]), before: match[3] !== undefined });
    }
    if (marks.length > 0) binding.editMarks = marks;
  } else if ((args.boundEditMark ?? []).length > 0) {
    throw new BoundRefusal("invalid_binding", "--bound-edit-mark belongs to an exact edit");
  }
  return binding;
}

// The line a run mark writes, and the statement that writes it, placed first in a function's body.
function editMarkRecord(name) {
  return `${REACH_RECORD}:${name}`;
}
function editMarkLines(name, indent) {
  return [
    `${indent}// @ts-ignore`,
    `${indent}try { process.getBuiltinModule("node:fs").appendFileSync(process.env.${REACH_ENV}, "${editMarkRecord(name)}\\n"); } catch (oproReachError) {}`
  ].join("\n");
}

// The edited file with its run marks written in. The edit itself was planned and checked without them
// (the planned hash is the hash of the edit alone); a mark is added only at a byte that is an opening
// brace in the original file and still is one after the edit, and never inside the edited bytes.
function withEditMarks(plan, binding) {
  if (!binding.editMarks || !REACH_MARKER_ON) {
    return plan;
  }
  const { start, end } = binding.edit;
  const delta = plan.mutated.length - plan.original.length;
  let written = plan.mutated;
  for (const mark of [...binding.editMarks].sort((a, b) => b.offset - a.offset)) {
    // A mark before a statement may sit exactly where the edit begins (the edit is the statement's first bytes).
    const atEditStart = mark.before && mark.offset === start;
    if (mark.offset >= start && mark.offset < end && !atEditStart) {
      throw new BoundRefusal("invalid_binding", "a run mark lies inside the edited bytes");
    }
    const at = mark.offset < start || atEditStart ? mark.offset : mark.offset + delta;
    const lineStart = at === 0 ? 0 : written.lastIndexOf(0x0a, at - 1) + 1;
    let indentEnd = lineStart;
    while (indentEnd < at && (written[indentEnd] === 0x20 || written[indentEnd] === 0x09)) {
      indentEnd += 1;
    }
    const lineIndent = written.subarray(lineStart, indentEnd).toString("latin1");
    if (mark.before) {
      // Right before a statement that begins after the body's opening brace and at or before the edit.
      if (!(mark.offset > binding.bodyStart && mark.offset <= start)) {
        throw new BoundRefusal("invalid_binding", "a run mark before a statement must lie inside the body, at or before the edit");
      }
      written = Buffer.concat([written.subarray(0, at), Buffer.from(`${editMarkLines(mark.name, "").replace("\n", `\n${lineIndent}`)}\n${lineIndent}`, "utf8"), written.subarray(at)]);
      continue;
    }
    if (plan.original[mark.offset] !== 0x7b || written[at] !== 0x7b) {
      throw new BoundRefusal("invalid_binding", "a run mark is not at the opening brace of a function body");
    }
    const indent = `${lineIndent}  `;
    written = Buffer.concat([written.subarray(0, at + 1), Buffer.from(`\n${editMarkLines(mark.name, indent)}`, "utf8"), written.subarray(at + 1)]);
  }
  return { ...plan, written, marks: binding.editMarks.map(mark => mark.name) };
}

// Which marked functions ran during the faulty run: "ran", "never_ran" or "unknown" for each mark.
function readEditMarks(reachFile, testAbs, binding) {
  const out = {};
  for (const mark of binding?.editMarks ?? []) {
    out[mark.name] = "unknown";
  }
  if (!reachFile || !binding?.editMarks) {
    return out;
  }
  try {
    const lines = readFileSync(reachFile, "utf8").split("\n");
    const hidden = testCanHideReach(testAbs);
    for (const mark of binding.editMarks) {
      out[mark.name] = lines.includes(editMarkRecord(mark.name)) ? "ran" : hidden ? "unknown" : "never_ran";
    }
  } catch {
    // unknown, as set
  }
  return out;
}

// The plain count the name search uses, on bytes: it knows nothing of strings, regexes, templates or comments.
function rawBraceClose(bytes, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < bytes.length; i += 1) {
    if (bytes[i] === 0x7b) {
      depth += 1;
    } else if (bytes[i] === 0x7d) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

// Every check that can be made before a byte is written. Returns the mutated bytes; writes nothing.
function planBoundMutation(original, binding, replacementBody, marker = REACH_MARKER_ON, typed = false) {
  const { statementStart, functionStart, bodyStart, bodyEnd, targets } = binding;
  if (sha256Hex(original) !== binding.fileSha256) {
    throw new BoundRefusal("stale_hash", "the target file is not the file the binding was made from");
  }
  const text = original.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(original)) {
    throw new BoundRefusal("not_utf8", "the target file does not survive a UTF-8 round trip unchanged");
  }
  if (!(statementStart <= functionStart && functionStart < bodyStart && bodyStart < bodyEnd && bodyEnd <= original.length)) {
    throw new BoundRefusal("invalid_binding", "the byte offsets are out of order or outside the file");
  }
  if (binding.route === "position") {
    checkPositionPrefix(original, binding);
  } else {
    checkBoundPrefix(original, binding);
  }
  const position = binding.route === "position";
  // The recorded body is the first block after the function's parameters: between the function's first
  // byte and the body's opening brace there is no brace outside parentheses. A body span that is a later
  // function's body, a block nested in this one, or a block inside a comment further down fails here.
  // (So does a return type or a type parameter written with braces: raw bytes cannot tell it from a body.)
  // One exception: a return type. After the parameter list closes, a `:` starts the declared return type,
  // and braces inside it (an object type) are accepted when they are balanced before the body begins.
  // The body is still confirmed below by its own opening brace and the raw brace count from it.
  let parenDepth = 0;
  let paramsClosed = false;
  let inReturnType = false;
  let typeBraces = 0;
  for (let i = functionStart; i < bodyStart; i += 1) {
    if (paramsClosed && !inReturnType && !ASCII_WHITESPACE_BYTES.has(original[i])) {
      inReturnType = original[i] === 0x3a;
      paramsClosed = false;
    }
    if (original[i] === 0x28) {
      parenDepth += 1;
    } else if (original[i] === 0x29) {
      parenDepth -= 1;
      if (parenDepth === 0 && !inReturnType) paramsClosed = true;
    } else if (inReturnType && parenDepth <= 0 && original[i] === 0x7b) {
      typeBraces += 1;
    } else if (inReturnType && parenDepth <= 0 && original[i] === 0x7d && typeBraces > 0) {
      typeBraces -= 1;
    } else if ((original[i] === 0x7b || original[i] === 0x7d) && parenDepth <= 0) {
      throw position
        ? new BoundRefusal("brace_in_signature", "a brace comes before the body, outside the parameters (a return type or type parameter written with braces); raw bytes cannot tell it from the body, so the function is not changed")
        : new BoundRefusal("brace_scan_mismatch", "the recorded body is not the first block after the function's parameters");
    }
  }
  if (typeBraces !== 0) {
    throw position
      ? new BoundRefusal("brace_in_signature", "the braces of the return type are not balanced before the body, so the body cannot be told from the type on raw bytes and the function is not changed")
      : new BoundRefusal("brace_scan_mismatch", "the recorded body is not the first block after the function's parameters");
  }
  // The raw brace count must land on the recorded end of the body, and the name search's own scan of the
  // same text must agree. One unbalanced brace inside a string, a regex, a template or a comment moves
  // both away from the parser's answer, and the function is refused instead of being cut in the wrong place.
  let textClose = -1;
  try {
    const openChar = original.subarray(0, bodyStart).toString("utf8").length;
    textClose = Buffer.byteLength(text.slice(0, findMatchingBrace(text, openChar)), "utf8");
  } catch {
    textClose = -1;
  }
  if (original[bodyStart] !== 0x7b || rawBraceClose(original, bodyStart) !== bodyEnd - 1 || textClose !== bodyEnd - 1) {
    throw position
      ? new BoundRefusal("brace_in_string", "a brace inside a string, regex, template or comment in the body throws off a raw brace count, so the body's end cannot be confirmed on raw bytes and the function is not changed")
      : new BoundRefusal("brace_scan_mismatch", "a raw brace count from the body's opening brace does not end at the recorded end of the body");
  }
  if (binding.edit) {
    return planBoundEdit(original, binding);
  }
  const lineStart = statementStart === 0 ? 0 : original.lastIndexOf(0x0a, statementStart - 1) + 1;
  let indentEnd = lineStart;
  while (indentEnd < statementStart && (original[indentEnd] === 0x20 || original[indentEnd] === 0x09)) {
    indentEnd += 1;
  }
  const indent = original.subarray(lineStart, indentEnd).toString("latin1");
  const replacement = Buffer.from(`{\n${bodyLines(replacementBody, `${indent}  `, marker, typed)}\n${indent}}`, "utf8");
  const mutated = Buffer.concat([original.subarray(0, bodyStart), replacement, original.subarray(bodyEnd)]);
  return { original, mutated, replacementBytes: replacement.length };
}

// A position binding: the function's own bytes are the bytes it was bound to, its body lies inside it, and the
// name it is declared under is written before the body as a whole name (an unnamed default: the statement
// begins `export default`). The file hash has already matched, so these catch a caller that sent offsets
// from a different parse, not a changed file.
function checkPositionPrefix(original, binding) {
  const { statementStart, functionStart, functionEnd, bodyStart, bodyEnd, name } = binding;
  if (!(statementStart <= functionStart && bodyEnd <= functionEnd && functionEnd <= original.length)) {
    throw new BoundRefusal("invalid_binding", "the byte offsets are out of order or outside the file");
  }
  if (sha256Hex(original.subarray(functionStart, functionEnd)) !== binding.functionSha256) {
    throw new BoundRefusal("function_hash_mismatch", "the bytes at the recorded position are not the function the binding was made from");
  }
  const signature = original.subarray(Math.min(statementStart, functionStart), bodyStart).toString("utf8");
  if (name === "default") {
    if (!/^export\s+default\b/.test(signature)) {
      throw new BoundRefusal("name_mismatch", "an unnamed default export must begin with export default");
    }
    return;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`(?<![\\p{ID_Continue}$\\u200c\\u200d#])${escaped}(?![\\p{ID_Continue}$\\u200c\\u200d])`, "u").test(signature)) {
    throw new BoundRefusal("name_mismatch", `${name} is not written before the recorded body; the position does not point at that function`);
  }
}

// A bound member: the statement begins where a name can begin, and nothing but the recorded names, each
// followed by `=`, comes before the function.
function checkBoundPrefix(original, binding) {
  const { statementStart, functionStart, targets } = binding;
  // The statement begins where a name can begin. A byte before it that continues a name or a member chain
  // (`book|shelf.count =`, `this.|shelf.count =`) means the bytes read below are the tail of another owner.
  // A non-ASCII character there is refused as well, unless it is white space (a byte order mark included).
  const previous = [...original.subarray(Math.max(0, statementStart - 4), statementStart).toString("utf8")].pop() ?? "";
  if (/^[A-Za-z0-9_$.]$/.test(previous) || (previous > "\u007f" && !/^\s$/u.test(previous))) {
    throw new BoundRefusal("prefix_mismatch", "the statement does not begin at the start of a name: the character before it belongs to a longer name");
  }
  // From the statement's first byte to the function's first byte there is nothing but the recorded names,
  // each followed by `=`. A span that points at another owner, another function, or one byte to either
  // side fails here.
  const prefix = original.subarray(statementStart, functionStart).toString("utf8");
  const links = prefix.split("=");
  const afterLastEquals = links.pop();
  const written = links.map(link => link.replace(/\s+/g, ""));
  if (
    /^\s/.test(prefix)
    || afterLastEquals.trim() !== ""
    || ASCII_WHITESPACE_BYTES.has(original[functionStart])
    || written.length !== targets.length
    || written.some((name, index) => name !== targets[index])
  ) {
    throw new BoundRefusal("prefix_mismatch", `the bytes before the function are not exactly ${targets.map(target => `${target} =`).join(" ")}`);
  }
}

// A few bytes strictly inside the body, which must be exactly the bytes the caller expects and one of the
// allowed token changes. Everything planBoundMutation checks about the binding has already passed.
function planBoundEdit(original, binding) {
  const { bodyStart, bodyEnd } = binding;
  const { start, end, expectSha256, replacement } = binding.edit;
  if (!(bodyStart < start && start < end && end < bodyEnd - 1)) {
    throw new BoundRefusal("edit_outside_body", "the edit does not lie strictly inside the recorded body");
  }
  const found = original.subarray(start, end);
  if (sha256Hex(found) !== expectSha256) {
    throw new BoundRefusal("edit_mismatch", "the bytes at the edit position are not the bytes the edit was planned for");
  }
  if (binding.edit.plannedSha256) {
    const planned = Buffer.concat([original.subarray(0, start), binding.edit.replacementBytes, original.subarray(end)]);
    if (planned.equals(original)) {
      throw new BoundRefusal("no_op_mutation", "the edit leaves the file unchanged");
    }
    if (sha256Hex(planned) !== binding.edit.plannedSha256) {
      throw new BoundRefusal("edit_mismatch", "the edit does not produce the file the caller planned");
    }
    return {
      original,
      mutated: planned,
      replacementBytes: binding.edit.replacementBytes.length,
      edit: { start, end, originalSha256: expectSha256, replacement }
    };
  }
  const token = BOUND_EDIT_TOKENS.find(entry => entry.original === found.toString("utf8") && entry.replacement === replacement);
  if (!token) {
    throw new BoundRefusal("operator_not_allowed", "the edit is not one of the allowed token changes");
  }
  if (token.word && (isNameByte(original[start - 1]) || original[start - 1] === 0x2e || isNameByte(original[end]))) {
    throw new BoundRefusal("edit_mismatch", "the edited bytes are part of a longer name");
  }
  if (!token.word && original[end] === 0x3d) {
    throw new BoundRefusal("edit_mismatch", "the `!` is part of an inequality operator, not a negation");
  }
  const mutated = Buffer.concat([original.subarray(0, start), Buffer.from(replacement, "utf8"), original.subarray(end)]);
  if (mutated.equals(original)) {
    throw new BoundRefusal("no_op_mutation", "the edit leaves the file unchanged");
  }
  return {
    original,
    mutated,
    replacementBytes: Buffer.byteLength(replacement, "utf8"),
    edit: { start, end, originalSha256: expectSha256, replacement }
  };
}

function mutateBound(writeAbs, copy, binding, replacementBody, marker = REACH_MARKER_ON) {
  // Only this script's own copy may be written: a real file under the temp folder made for this run,
  // never the checkout file and never a link that leads back to it.
  const realWrite = realpathSync(writeAbs);
  if (
    !lstatSync(writeAbs).isFile()
    || !isInsideDir(realpathSync(copy.tmpRoot), realWrite)
    || realWrite === realpathSync(copy.checkoutAbs)
  ) {
    throw new BoundRefusal("write_outside_copy", "the file to be changed is not inside this run's own temp folder");
  }
  const plan = withEditMarks(planBoundMutation(readFileSync(writeAbs), binding, replacementBody, marker, isTypeScriptFile(writeAbs)), binding.edit ? binding : {});
  writeFileSync(writeAbs, plan.written ?? plan.mutated);
  return plan;
}

function boundSummary(binding, plan) {
  return {
    fileSha256: binding.fileSha256,
    mutatedSha256: sha256Hex(plan.mutated),
    // An exact edit changes only its own span; a whole-body replacement changes the body.
    changedBytes: plan.edit ? { start: plan.edit.start, end: plan.edit.end } : { start: binding.bodyStart, end: binding.bodyEnd },
    replacementBytes: plan.replacementBytes,
    targets: binding.targets,
    ...(binding.route === "position" ? { route: "position", name: binding.name } : {}),
    ...(plan.edit ? { edit: plan.edit, bodyBytes: { start: binding.bodyStart, end: binding.bodyEnd } } : {})
  };
}

// One hunk is enough: a bound mutation replaces a single run of bytes.
function unifiedDiff(relPath, before, after) {
  const split = text => {
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") {
      lines.pop();
    } else {
      lines[lines.length - 1] += "\n\\ No newline at end of file";
    }
    return lines;
  };
  const a = split(before);
  const b = split(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head += 1;
  }
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    tail += 1;
  }
  if (head === a.length && head === b.length) {
    return "";
  }
  const from = Math.max(0, head - DIFF_CONTEXT_LINES);
  const leading = a.slice(from, head);
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  const trailing = a.slice(a.length - tail, a.length - tail + Math.min(tail, DIFF_CONTEXT_LINES));
  const oldCount = leading.length + removed.length + trailing.length;
  const newCount = leading.length + added.length + trailing.length;
  const rel = relPath.split(path.sep).join("/");
  return [
    `--- a/${rel}`,
    `+++ b/${rel}`,
    `@@ -${oldCount === 0 ? from : from + 1},${oldCount} +${newCount === 0 ? from : from + 1},${newCount} @@`,
    ...leading.map(line => ` ${line}`),
    ...removed.map(line => `-${line}`),
    ...added.map(line => `+${line}`),
    ...trailing.map(line => ` ${line}`),
    ""
  ].join("\n");
}

function firstExisting(paths) {
  return paths.find(candidate => existsSync(candidate)) ?? paths[0];
}

function localToolRoot() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(scriptDir, "../..");
}

function defaultVitestBin(root, workspaceRoot) {
  return firstExisting([
    path.join(root, "node_modules/vitest/vitest.mjs"),
    ...(workspaceRoot && workspaceRoot !== root
      ? [path.join(workspaceRoot, "node_modules/vitest/vitest.mjs")]
      : []),
    path.join(localToolRoot(), "node_modules/vitest/vitest.mjs")
  ]);
}

function defaultJestBin(root, workspaceRoot) {
  return firstExisting([
    path.join(root, "node_modules/jest/bin/jest.js"),
    ...(workspaceRoot && workspaceRoot !== root
      ? [path.join(workspaceRoot, "node_modules/jest/bin/jest.js")]
      : []),
    path.join(localToolRoot(), "node_modules/jest/bin/jest.js")
  ]);
}

function defaultMochaBin(root, workspaceRoot) {
  return firstExisting([
    path.join(root, "node_modules/mocha/bin/mocha.js"),
    ...(workspaceRoot && workspaceRoot !== root
      ? [path.join(workspaceRoot, "node_modules/mocha/bin/mocha.js")]
      : []),
    path.join(localToolRoot(), "node_modules/mocha/bin/mocha.js")
  ]);
}

function hasMochaConfig(root) {
  const pkg = readPackageJson(root);
  return Boolean(pkg?.mocha) || hasAnyFile(root, [
    ".mocharc.js",
    ".mocharc.cjs",
    ".mocharc.mjs",
    ".mocharc.json"
  ]);
}

function dynamicProofReporterPath() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(scriptDir, "dynamic-proof-vitest-reporter.mjs");
}

function dynamicProofJestReporterPath() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(scriptDir, "dynamic-proof-jest-reporter.cjs");
}

function dynamicProofMochaReporterPath() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(scriptDir, "dynamic-proof-mocha-reporter.cjs");
}

function readPackageJson(root) {
  try {
    return JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

function hasAnyFile(root, names) {
  return names.some(name => existsSync(path.join(root, name)));
}

function packageText(pkg) {
  if (!pkg) {
    return "";
  }
  return JSON.stringify({
    scripts: pkg.scripts ?? {},
    dependencies: pkg.dependencies ?? {},
    devDependencies: pkg.devDependencies ?? {},
    jest: pkg.jest,
    vitest: pkg.vitest
  });
}

function hasPackageDependency(pkg, names) {
  const deps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
    ...(pkg?.optionalDependencies ?? {})
  };
  return names.some(name => Object.prototype.hasOwnProperty.call(deps, name));
}

// ── M-3 (aspect 1): detect the TS/JS workspace root so a hoisted runner + dependency cache resolve ──
// A focused package inside a monorepo (e.g. a Medusa package) carries no package-local node_modules —
// the runner (jest/vitest) and its deps are HOISTED to the workspace root. Walk UP from the package
// root to the nearest ancestor that declares a workspace (npm/yarn/bun `workspaces`, or a
// pnpm-workspace.yaml); fall back to the package root when none is found within bounds (single-package
// repos like Hono → no-op). Detection only relocates WHERE node_modules is linked/resolved; a wrong
// guess makes the dependency fail to resolve → honest unrunnable, never a false proof, so workspace
// glob-membership need not be checked here.
const WORKSPACE_DETECT_MAX_UP_LEVELS = 12;

function packageDeclaresWorkspaces(dir) {
  const pkg = readPackageJson(dir);
  const ws = pkg?.workspaces;
  if (Array.isArray(ws)) {
    return ws.length > 0;
  }
  // yarn classic shape: { "workspaces": { "packages": [...] } }
  if (ws && typeof ws === "object" && Array.isArray(ws.packages)) {
    return ws.packages.length > 0;
  }
  return false;
}

function isWorkspaceRootDir(dir) {
  return (
    packageDeclaresWorkspaces(dir) ||
    existsSync(path.join(dir, "pnpm-workspace.yaml")) ||
    existsSync(path.join(dir, "pnpm-workspace.yml")) ||
    existsSync(path.join(dir, "lerna.json"))
  );
}

function detectWorkspaceRoot(packageRoot) {
  let dir = path.dirname(packageRoot);
  for (let level = 0; level < WORKSPACE_DETECT_MAX_UP_LEVELS; level += 1) {
    if (isWorkspaceRootDir(dir)) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return packageRoot;
}

// ── M-3 (aspect 2): resolve TS/JS WORKSPACE PACKAGE deps — copy sibling output/source + config helpers ──
// A focused monorepo package imports SIBLING workspace packages by package NAME (e.g. Medusa's
// `@medusajs/*`). In the isolated single-package sandbox those bare imports don't resolve (no local
// node_modules, and the name is not a published package), so the baseline fails to resolve → red. Aspect-2
// (1) discovers the target's DECLARED workspace-dep closure — direct deps + a bounded transitive closure of
// workspace-dep-of-workspace-dep, NEVER a published npm package; (2) for each sibling copies its BUILT
// output (dist subtree + package.json) when the runtime entry is built, else its SOURCE (src + tsconfig),
// as bytes into the disposable sandbox mono tree; and (3) injects a package-name resolver alias (bare entry
// + exact `exports` subpaths + catch-all) — reusing M-2's Vitest resolve.alias / Jest moduleNameMapper
// injection — so the COPY resolves and WINS over the read-only workspace-root node_modules link (runner
// aliases resolve before node_modules). It also copies a bounded closure of RELATIVE helpers required by
// package-local runner CONFIG files (the Medusa `jest.config.js → ../../../define_jest_config` shape).
// This ONLY changes what is present + how imports resolve; the proof gate (mutation/baseline/mutant/
// classify) is untouched. Any cap/ambiguity/cycle/unresolved entry → WorkspaceMirrorAbort → mirror nothing
// → the bare import stays unresolved → honest unrunnable, never a false proof. The credited mutation still
// touches ONLY the target file, in the mutant copy.
const SIBLING_MAX_PACKAGES = 32;
const SIBLING_MAX_DEPTH = 3;
const SIBLING_MAX_FILES = 20_000;
const SIBLING_MAX_BYTES = 128 * 1024 * 1024;
const WORKSPACE_GLOB_MAX_DIRS = 4096;
const CONFIG_HELPER_MAX_DEPTH = 3;
const CONFIG_HELPER_MAX_FILES = 32;
const CONFIG_HELPER_MAX_BYTES = 2 * 1024 * 1024;
const RUNTIME_EXPORT_CONDITIONS = ["node", "import", "require", "default", "module"];
const RUNNER_CONFIG_FILES = [
  "package.json",
  "tsconfig.json",
  "tsconfig.spec.json",
  ".mocharc.js", ".mocharc.cjs", ".mocharc.mjs", ".mocharc.json",
  "jest.config.js", "jest.config.cjs", "jest.config.mjs", "jest.config.ts", "jest.config.json",
  "vitest.config.js", "vitest.config.cjs", "vitest.config.mjs", "vitest.config.ts", "vitest.config.mts",
  "vite.config.js", "vite.config.cjs", "vite.config.mjs", "vite.config.ts", "vite.config.mts"
];
const HELPER_RESOLVE_EXTS = ["", ".js", ".cjs", ".mjs", ".ts", ".cts", ".mts", ".json"];

class WorkspaceMirrorAbort extends Error {}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isRealDir(candidate) {
  try {
    return lstatSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isRealFile(candidate) {
  try {
    return lstatSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveFileWithin(root, rel) {
  // Resolve rel against root; return null (fail-safe) if it escapes root.
  const abs = path.resolve(root, rel);
  const relative = path.relative(root, abs);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  return abs;
}

function workspaceDepNames(pkg, includeDev) {
  // Direct deps consider devDependencies too (a package can import a sibling only in its tests); the
  // transitive walk uses runtime deps only (dependencies + peerDependencies).
  const deps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
    ...(includeDev ? (pkg?.devDependencies ?? {}) : {})
  };
  return Object.keys(deps);
}

function readWorkspacePatterns(workspaceRoot) {
  const pkg = readPackageJson(workspaceRoot);
  const ws = pkg?.workspaces;
  if (Array.isArray(ws)) {
    return ws.filter(entry => typeof entry === "string");
  }
  if (ws && typeof ws === "object" && Array.isArray(ws.packages)) {
    return ws.packages.filter(entry => typeof entry === "string");
  }
  for (const name of ["pnpm-workspace.yaml", "pnpm-workspace.yml"]) {
    const file = path.join(workspaceRoot, name);
    if (existsSync(file)) {
      return parsePnpmWorkspacePackages(file);
    }
  }
  const lernaFile = path.join(workspaceRoot, "lerna.json");
  if (existsSync(lernaFile)) {
    try {
      const lerna = JSON.parse(readFileSync(lernaFile, "utf8"));
      if (Array.isArray(lerna.packages)) {
        return lerna.packages.filter(entry => typeof entry === "string");
      }
    } catch {
      return [];
    }
  }
  return [];
}

function parsePnpmWorkspacePackages(file) {
  // Minimal YAML: collect the list items under the top-level `packages:` key. Fail-safe → [].
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const patterns = [];
  let inPackages = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^packages\s*:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) {
      continue;
    }
    const item = /^\s*-\s*['"]?([^'"#\r\n]+?)['"]?\s*(?:#.*)?$/.exec(line);
    if (item) {
      patterns.push(item[1].trim());
      continue;
    }
    if (/^\S/.test(line)) {
      break; // a new top-level key ends the packages list
    }
  }
  return patterns;
}

function collectDirsRecursive(base, out, tick) {
  out.push(base);
  for (const name of safeReaddir(base)) {
    if (MIRROR_SKIP_DIRS.has(name)) {
      continue;
    }
    const child = path.join(base, name);
    if (isRealDir(child)) {
      tick();
      collectDirsRecursive(child, out, tick);
    }
  }
}

function expandWorkspaceGlob(workspaceRoot, pattern) {
  // Support literal segments, `*` (one dir), and `**` (any depth). Returns member dirs that contain a
  // package.json. Symlinked dirs are excluded (isRealDir). Throws WorkspaceMirrorAbort past the dir cap.
  const segments = pattern.split("/").filter(Boolean);
  let frontier = [workspaceRoot];
  let scanned = 0;
  const tick = () => {
    scanned += 1;
    if (scanned > WORKSPACE_GLOB_MAX_DIRS) {
      throw new WorkspaceMirrorAbort("workspace glob expands too many directories");
    }
  };
  for (const segment of segments) {
    const next = [];
    for (const base of frontier) {
      if (segment === "**") {
        collectDirsRecursive(base, next, tick);
      } else if (segment === "*") {
        for (const name of safeReaddir(base)) {
          if (MIRROR_SKIP_DIRS.has(name)) {
            continue;
          }
          const child = path.join(base, name);
          if (isRealDir(child)) {
            tick();
            next.push(child);
          }
        }
      } else {
        const child = path.join(base, segment);
        if (isRealDir(child)) {
          next.push(child);
        }
      }
    }
    frontier = next;
  }
  return frontier.filter(dir => existsSync(path.join(dir, "package.json")));
}

function enumerateWorkspaceMembers(workspaceRoot) {
  // Map packageName → packageRoot for members matched by the workspace globs. Negation globs (!glob) are
  // ignored. Throws WorkspaceMirrorAbort on a duplicate member name (ambiguous → fail closed).
  const members = new Map();
  const dirs = new Set();
  for (const pattern of readWorkspacePatterns(workspaceRoot)) {
    if (pattern.startsWith("!")) {
      continue;
    }
    for (const dir of expandWorkspaceGlob(workspaceRoot, pattern)) {
      dirs.add(dir);
    }
  }
  for (const dir of dirs) {
    const name = readPackageJson(dir)?.name;
    if (typeof name !== "string" || name === "") {
      continue;
    }
    const existing = members.get(name);
    if (existing !== undefined && existing !== dir) {
      throw new WorkspaceMirrorAbort(`ambiguous workspace member name: ${name}`);
    }
    members.set(name, dir);
  }
  return members;
}

function collectWorkspaceSiblings(packageRoot, members) {
  // BFS the DECLARED workspace-dep closure. A dep whose name is not a workspace member is a published
  // package → never copied. Throws WorkspaceMirrorAbort past the package cap. Returns [{ name, root }].
  const targetPkg = readPackageJson(packageRoot);
  if (!targetPkg) {
    return [];
  }
  const chosen = new Map();
  const queue = workspaceDepNames(targetPkg, true)
    .filter(name => members.has(name))
    .map(name => ({ name, depth: 1 }));
  while (queue.length > 0) {
    const { name, depth } = queue.shift();
    if (chosen.has(name)) {
      continue;
    }
    const root = members.get(name);
    if (root === undefined) {
      continue;
    }
    chosen.set(name, root);
    if (chosen.size > SIBLING_MAX_PACKAGES) {
      throw new WorkspaceMirrorAbort("too many workspace siblings");
    }
    if (depth >= SIBLING_MAX_DEPTH) {
      continue; // don't traverse deeper; a needed dep past the cap stays unresolved → honest unrunnable
    }
    for (const childName of workspaceDepNames(readPackageJson(root), false)) {
      if (members.has(childName) && !chosen.has(childName)) {
        queue.push({ name: childName, depth: depth + 1 });
      }
    }
  }
  return [...chosen.entries()].map(([name, root]) => ({ name, root }));
}

function resolveExportsCondition(value) {
  // Resolve an `exports` value (string or conditions object) to a RUNTIME target string. `types` is never
  // a runtime condition and is skipped. Returns null when unresolvable / blocked (a null export).
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const condition of RUNTIME_EXPORT_CONDITIONS) {
      if (Object.prototype.hasOwnProperty.call(value, condition)) {
        const resolved = resolveExportsCondition(value[condition]);
        if (resolved) {
          return resolved;
        }
      }
    }
  }
  return null;
}

function runtimeEntryRel(pkg) {
  // The sibling's RUNTIME entry: exports "." (or a bare conditions object), else main, else module, else
  // node's index.js default. `types` is type-only and is never the runtime entry.
  const exp = pkg?.exports;
  if (exp !== undefined) {
    if (typeof exp === "string") {
      return exp;
    }
    if (exp && typeof exp === "object" && !Array.isArray(exp)) {
      if (Object.prototype.hasOwnProperty.call(exp, ".")) {
        return resolveExportsCondition(exp["."]);
      }
      const keys = Object.keys(exp);
      if (keys.length > 0 && !keys.some(key => key.startsWith("."))) {
        return resolveExportsCondition(exp);
      }
    }
  }
  if (typeof pkg?.main === "string") {
    return pkg.main;
  }
  if (typeof pkg?.module === "string") {
    return pkg.module;
  }
  return "index.js";
}

function topLevelSegment(rel) {
  return rel.split("/").filter(Boolean)[0] ?? "";
}

function sourcePackageSegments(siblingRoot) {
  const skip = new Set([
    "node_modules",
    ".git",
    ".orangepro",
    "test",
    "tests",
    "__tests__",
    "coverage",
    "dist"
  ]);
  return safeReaddir(siblingRoot).filter(name => {
    if (skip.has(name)) {
      return false;
    }
    const abs = path.join(siblingRoot, name);
    if (isRealDir(abs)) {
      return true;
    }
    return /\.(?:ts|tsx|cts|mts|js|jsx|cjs|mjs|json)$/.test(name);
  });
}

function isTypeOnlyPackage(pkg) {
  // A TYPE-ONLY workspace package declares type information (`types`/`typings`) and NO usable runtime
  // entry. BLANK runtime fields do NOT count as a runtime entry — Medplum's @medplum/fhirtypes ships
  // `{ "main": "", "types": "dist/index.d.ts" }`, and `main: ""` / `module: ""` / `exports: null` all mean
  // "no runtime entry". Conservative: a NON-empty runtime field ⇒ not type-only, so a genuinely broken
  // runtime package (e.g. `main: "dist/missing.js"`) still fails closed.
  const isNonEmpty = value => typeof value === "string" && value.trim() !== "";
  const hasTypes = isNonEmpty(pkg?.types) || isNonEmpty(pkg?.typings);
  const hasRuntimeField =
    isNonEmpty(pkg?.main) || isNonEmpty(pkg?.module) || (pkg?.exports !== undefined && pkg?.exports !== null);
  return hasTypes && !hasRuntimeField;
}

function packageDeclaresRuntimeEntry(pkg) {
  const isNonEmpty = value => typeof value === "string" && value.trim() !== "";
  return isNonEmpty(pkg?.main) || isNonEmpty(pkg?.module) || (pkg?.exports !== undefined && pkg?.exports !== null);
}

function planSiblingCopy(name, siblingRoot) {
  // Resolve the runtime entry (built vs source), the byte-copy targets, and the resolver aliases for one
  // sibling. Returns null to SKIP a type-only package (no runtime mirror); throws WorkspaceMirrorAbort
  // when a package that declares a runtime entry can't be resolved on disk (fail closed).
  const pkg = readPackageJson(siblingRoot);
  const declaredRuntime = packageDeclaresRuntimeEntry(pkg);
  let entryRel = runtimeEntryRel(pkg);
  let normalizedEntry = typeof entryRel === "string" ? entryRel.replace(/^\.\//, "") : "";
  let entryAbs = normalizedEntry ? resolveFileWithin(siblingRoot, normalizedEntry) : null;
  if (!declaredRuntime && (normalizedEntry === "" || entryAbs === null || !isRealFile(entryAbs))) {
    for (const candidate of ["index.ts", "index.tsx", "index.mts", "index.cts", "src/index.ts", "src/index.tsx", "src/index.mts", "src/index.cts"]) {
      const candidateAbs = resolveFileWithin(siblingRoot, candidate);
      if (candidateAbs !== null && isRealFile(candidateAbs)) {
        entryRel = candidate;
        normalizedEntry = candidate;
        entryAbs = candidateAbs;
        break;
      }
    }
  }
  if (normalizedEntry === "" || entryAbs === null || !isRealFile(entryAbs)) {
    // No resolvable RUNTIME entry. A TYPE-ONLY package (types but no main/module/exports) is not a
    // runtime dependency — a `import type` of it is erased at transform, and a value import still
    // resolves via the read-only node_modules link. Skip it WITHOUT aborting the whole sibling mirror
    // (so real runtime siblings like @medplum/core still copy). It is NEVER runtime evidence.
    if (isTypeOnlyPackage(pkg)) {
      return null;
    }
    // A package that DECLARES a runtime entry we cannot resolve → genuine blocker → fail closed.
    throw new WorkspaceMirrorAbort(`workspace_package_unresolved: ${name}`);
  }
  const isSource = /\.(?:ts|tsx|cts|mts)$/.test(entryAbs);
  const rootEntry = !normalizedEntry.includes("/");
  const segments = new Set(
    (isSource && !declaredRuntime) || rootEntry
      ? sourcePackageSegments(siblingRoot)
      : [topLevelSegment(normalizedEntry)]
  );
  const subpathAliases = [];
  const exp = pkg?.exports;
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    for (const [key, value] of Object.entries(exp)) {
      if (key === "." || !key.startsWith("./") || key.includes("*")) {
        continue; // wildcard subpath patterns fall through to the catch-all alias
      }
      const target = resolveExportsCondition(value);
      if (typeof target !== "string" || !target.startsWith(".")) {
        continue;
      }
      const normalizedTarget = target.replace(/^\.\//, "");
      const targetAbs = resolveFileWithin(siblingRoot, normalizedTarget);
      if (targetAbs === null || !isRealFile(targetAbs)) {
        continue; // unresolved subpath → let the import fail → honest unrunnable
      }
      segments.add(topLevelSegment(normalizedTarget));
      subpathAliases.push({ subpath: key.slice(2), targetRel: normalizedTarget });
    }
  }
  return {
    name,
    siblingRoot,
    entryRel: normalizedEntry,
    isSource,
    runtimeOnly: rootEntry && !isSource && declaredRuntime,
    segments: [...segments].filter(Boolean),
    subpathAliases
  };
}

function assertSiblingBudget(plans) {
  // Pre-scan the sibling copy targets and abort BEFORE any copy if they exceed the file/byte caps, so an
  // over-cap closure mirrors nothing (never a half-copied sandbox).
  let files = 0;
  let bytes = 0;
  const seen = new Set();
  const visit = source => {
    let stat;
    try {
      stat = lstatSync(source);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) {
      return;
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(source)) {
        if (!MIRROR_SKIP_DIRS.has(name)) {
          visit(path.join(source, name));
        }
      }
      return;
    }
    if (stat.isFile()) {
      files += 1;
      bytes += stat.size;
      if (files > SIBLING_MAX_FILES) {
        throw new WorkspaceMirrorAbort("workspace siblings have too many files");
      }
      if (bytes > SIBLING_MAX_BYTES) {
        throw new WorkspaceMirrorAbort("workspace siblings are too large");
      }
    }
  };
  for (const plan of plans) {
    const targets = ["package.json", ...(plan.isSource ? ["tsconfig.json"] : []), ...plan.segments];
    for (const rel of targets) {
      const source = path.join(plan.siblingRoot, rel);
      if (seen.has(source) || !existsSync(source)) {
        continue;
      }
      seen.add(source);
      visit(source);
    }
  }
}

function relativeImportSpecifiers(file) {
  // Heuristic scan of a runner CONFIG file for RELATIVE require()/import specifiers. Not a full parser; a
  // specifier that doesn't resolve to a real file is skipped (→ the real config load fails → honest
  // unrunnable). ponytail: regex heuristic, upgrade to an AST walk if a real config confuses it.
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const specifiers = new Set();
  const patterns = [
    /require\(\s*["']([^"']+)["']\s*\)/g,
    /import\s+(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/g,
    /import\(\s*["']([^"']+)["']\s*\)/g,
    /export\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(raw)) !== null) {
      if (match[1].startsWith(".")) {
        specifiers.add(match[1]);
      }
    }
  }
  return [...specifiers];
}

function packageJsonMochaRequireSpecifiers(file) {
  if (path.basename(file) !== "package.json") {
    return [];
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const raw = pkg?.mocha?.require;
  const entries = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  return entries
    .filter(entry => typeof entry === "string")
    .filter(entry => entry.startsWith(".") || (!entry.startsWith("@") && !entry.startsWith("node_modules/") && isRealFile(path.resolve(path.dirname(file), entry))))
    .map(entry => entry.startsWith(".") ? entry : `./${entry}`);
}

function resolveHelperSpecifier(fromDir, specifier) {
  // Resolve a RELATIVE config-helper specifier to concrete file(s). Files-only, plus an explicit directory
  // module that carries a package.json `main`. Returns { entry, files } or null (unresolvable → skip).
  const base = path.resolve(fromDir, specifier);
  for (const ext of HELPER_RESOLVE_EXTS) {
    const candidate = ext === "" ? base : `${base}${ext}`;
    if (isRealFile(candidate)) {
      return { entry: candidate, files: [candidate] };
    }
  }
  if (isRealDir(base)) {
    const pkgPath = path.join(base, "package.json");
    const main = readPackageJson(base)?.main;
    if (isRealFile(pkgPath) && typeof main === "string") {
      const mainAbs = resolveFileWithin(base, main.replace(/^\.\//, ""));
      if (mainAbs !== null && isRealFile(mainAbs)) {
        return { entry: mainAbs, files: [pkgPath, mainAbs] };
      }
    }
  }
  return null;
}

function collectConfigHelpers(packageRoot, workspaceRoot) {
  // Follow RELATIVE requires/imports from package-local runner CONFIG files to a bounded closure of helper
  // files that resolve OUTSIDE the package but INSIDE the workspace root (the Medusa
  // `jest.config.js → ../../../define_jest_config` shape). Returns absolute file paths to byte-copy.
  // Throws WorkspaceMirrorAbort (→ mirror nothing → honest unrunnable) on a cap breach or a relative
  // import that escapes the workspace root.
  if (workspaceRoot === packageRoot) {
    return [];
  }
  const toCopy = new Set();
  const visited = new Set();
  const queue = [];
  for (const name of RUNNER_CONFIG_FILES) {
    const configAbs = path.join(packageRoot, name);
    if (isRealFile(configAbs)) {
      queue.push({ file: configAbs, depth: 0 });
    }
    const workspaceConfigAbs = path.join(workspaceRoot, name);
    if (workspaceConfigAbs !== configAbs && isRealFile(workspaceConfigAbs)) {
      toCopy.add(workspaceConfigAbs);
      queue.push({ file: workspaceConfigAbs, depth: 0 });
    }
  }
  let files = 0;
  let bytes = 0;
  while (queue.length > 0) {
    const { file, depth } = queue.shift();
    if (visited.has(file)) {
      continue;
    }
    visited.add(file);
    for (const specifier of [...relativeImportSpecifiers(file), ...packageJsonMochaRequireSpecifiers(file)]) {
      const resolved = resolveHelperSpecifier(path.dirname(file), specifier);
      if (resolved === null) {
        continue;
      }
      if (resolved.entry === packageRoot || isInsideDir(packageRoot, resolved.entry)) {
        continue; // inside the package: already copied with the package
      }
      for (const helperFile of resolved.files) {
        if (!isInsideDir(workspaceRoot, helperFile)) {
          throw new WorkspaceMirrorAbort("workspace_config_helper_missing: relative import escapes the workspace root");
        }
        if (toCopy.has(helperFile)) {
          continue;
        }
        toCopy.add(helperFile);
        files += 1;
        let size = 0;
        try {
          size = lstatSync(helperFile).size;
        } catch {
          size = 0;
        }
        bytes += size;
        if (files > CONFIG_HELPER_MAX_FILES) {
          throw new WorkspaceMirrorAbort("workspace_config_helper_missing: too many helper files");
        }
        if (bytes > CONFIG_HELPER_MAX_BYTES) {
          throw new WorkspaceMirrorAbort("workspace_config_helper_missing: helper closure too large");
        }
      }
      if (depth + 1 <= CONFIG_HELPER_MAX_DEPTH) {
        queue.push({ file: resolved.entry, depth: depth + 1 });
      }
    }
  }
  return [...toCopy];
}

function detectRunner(root, args) {
  if (args.runner !== "auto") {
    return args.runner;
  }
  const pkg = readPackageJson(root);
  const workspacePkg = args.workspaceRoot && args.workspaceRoot !== root ? readPackageJson(args.workspaceRoot) : null;
  const text = packageText(pkg);
  const workspaceText = packageText(workspacePkg);
  const hasJestPackage = hasPackageDependency(pkg, [
    "jest",
    "jest-cli",
    "@jest/core",
    "babel-jest",
    "ts-jest",
    "@swc/jest",
    "jest-environment-node",
    "jest-environment-jsdom"
  ]) || hasPackageDependency(workspacePkg, [
    "jest",
    "jest-cli",
    "@jest/core",
    "babel-jest",
    "ts-jest",
    "@swc/jest",
    "jest-environment-node",
    "jest-environment-jsdom"
  ]);
  const hasJest = hasAnyFile(root, [
    "jest.config.js",
    "jest.config.cjs",
    "jest.config.mjs",
    "jest.config.ts",
    "jest.config.json"
  ]) || hasJestPackage || /(?:^|["\s:@/])jest(?:["\s:]|$)/.test(`${text}\n${workspaceText}`) || Boolean(pkg?.jest) || Boolean(workspacePkg?.jest);
  const hasVitestPackage = hasPackageDependency(pkg, ["vitest", "@vitest/ui", "@vitest/coverage-v8"])
    || hasPackageDependency(workspacePkg, ["vitest", "@vitest/ui", "@vitest/coverage-v8"]);
  const hasVitest = hasAnyFile(root, [
    "vitest.config.js",
    "vitest.config.cjs",
    "vitest.config.mjs",
    "vitest.config.ts"
  ]) || hasVitestPackage || /(?:^|["\s:@/])vitest(?:["\s:]|$)/.test(`${text}\n${workspaceText}`) || Boolean(pkg?.vitest) || Boolean(workspacePkg?.vitest);
  const hasMochaPackage = hasPackageDependency(pkg, ["mocha", "@types/mocha", "chai", "@types/chai"])
    || hasPackageDependency(workspacePkg, ["mocha", "@types/mocha", "chai", "@types/chai"]);
  const hasMocha = hasAnyFile(root, [
    ".mocharc.js",
    ".mocharc.cjs",
    ".mocharc.mjs",
    ".mocharc.json",
    "mocha.opts"
  ]) || hasMochaPackage || /(?:^|["\s:@/])mocha(?:["\s:]|$)/.test(`${text}\n${workspaceText}`);
  const detected = [
    hasJest ? "jest" : null,
    hasVitest ? "vitest" : null,
    hasMocha ? "mocha" : null
  ].filter(Boolean);
  // Node's own runner needs no package. A test file that loads `node:test` is run by it, whatever else
  // is installed; with no other runner found, a `--test` in the package's test script says the same.
  if (testFileLoadsNodeTest(args.testAbs)) {
    return "node:test";
  }
  if (detected.length === 1) {
    return detected[0];
  }
  if (detected.length === 0) {
    return [pkg, workspacePkg].some(one => NODE_TEST_SCRIPT_RE.test(testScriptOf(one))) ? "node:test" : "unknown";
  }
  return preferredRunner(detected, root, args, [pkg, workspacePkg]);
}

const NODE_TEST_IMPORT_RE = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["']node:test["']/;
const NODE_TEST_SCRIPT_RE = /(?:^|[\s&;|("'])(?:node|tsx)\s+(?:[^&;|]*\s)?--test(?:$|[\s"';&|)=])/;

function testScriptOf(pkg) {
  return typeof pkg?.scripts?.test === "string" ? pkg.scripts.test : "";
}

function testFileLoadsNodeTest(testAbs) {
  try {
    return testAbs ? NODE_TEST_IMPORT_RE.test(readFileSync(testAbs, "utf8")) : false;
  } catch {
    return false;
  }
}

const RUNNER_CONFIG_FILES_BY_RUNNER = {
  jest: ["jest.config.js", "jest.config.cjs", "jest.config.mjs", "jest.config.ts", "jest.config.json"],
  vitest: ["vitest.config.js", "vitest.config.cjs", "vitest.config.mjs", "vitest.config.ts", "vitest.workspace.ts", "vitest.workspace.js"],
  mocha: [".mocharc.js", ".mocharc.cjs", ".mocharc.mjs", ".mocharc.json", ".mocharc.yml", ".mocharc.yaml", "mocha.opts"]
};

const RUNNER_TEST_IMPORT_RE = {
  vitest: /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["']vitest["']/,
  jest: /(?:\bfrom\s*|\brequire\s*\(\s*)["']@jest\/globals["']/,
  mocha: /(?:\bfrom\s*|\brequire\s*\(\s*)["']mocha["']/
};

// More than one runner is installed (for example vitest for the project and mocha
// for fixtures). Choose by the evidence closest to the test: the test file's own
// import, then a runner config file, then the `test` script. A choice is made only
// when exactly one detected runner matches; otherwise the runner stays unknown.
function preferredRunner(detected, root, args, pkgs) {
  const only = (matches) => {
    const hits = detected.filter(matches);
    return hits.length === 1 ? hits[0] : null;
  };
  let testText = "";
  try {
    testText = args.testAbs ? readFileSync(args.testAbs, "utf8") : "";
  } catch {
    testText = "";
  }
  const roots = [root, args.workspaceRoot].filter(Boolean);
  const testScripts = pkgs.map(pkg => (typeof pkg?.scripts?.test === "string" ? pkg.scripts.test : "")).join("\n");
  return only(runner => RUNNER_TEST_IMPORT_RE[runner].test(testText))
    ?? only(runner => roots.some(dir => hasAnyFile(dir, RUNNER_CONFIG_FILES_BY_RUNNER[runner])))
    ?? only(runner => new RegExp(`(?:^|[\\s/&;|("'])${runner}(?:$|[\\s"';&|)])`).test(testScripts))
    ?? "unknown";
}

function assertRunnerBin(runner, binPath) {
  if (!existsSync(binPath)) {
    throw new Error(`${runner} runner binary not found: ${binPath}`);
  }
}

// Set for the mutated run only, and last, so a --test-env entry cannot point it elsewhere.
function reachEnv(reachFile) {
  return reachFile ? { [REACH_ENV]: reachFile } : {};
}

function sanitizedEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir(),
    NODE_ENV: "test",
    CI: "1",
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    ...extra
  };
  for (const key of Object.keys(env)) {
    if (isSecretEnvKey(key)) {
      delete env[key];
    }
  }
  return env;
}

function escapeRegexLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function detectRunnerConfig(repoRoot, candidates) {
  return candidates.find(name => existsSync(path.join(repoRoot, name))) ?? null;
}

function vitestAliasArrayExpr(aliases) {
  // Vite string `find` prefix-matches `find` and `find/...`, so a wildcard "@b/*" maps by find="@b".
  // A non-wildcard key is matched exactly via /^key$/ so it cannot shadow sibling imports.
  const entries = aliases.map(alias => {
    const find = alias.star
      ? JSON.stringify(alias.key.replace(/\/\*$/, ""))
      : `/^${escapeRegexLiteral(alias.key)}$/`;
    return `{ find: ${find}, replacement: ${JSON.stringify(alias.replacement)} }`;
  });
  return `[${entries.join(", ")}]`;
}

function writeVitestAliasConfig(repoRoot, monoRoot, baseConfigRel, aliases) {
  // Generate a config that ONLY adds resolve.alias (+ server.fs.allow for the sandbox mono tree,
  // since the copied sibling source sits outside the package root). If the repo already has a
  // config, mergeConfig it so plugins/reporters/rootDir are preserved (never clobbered). The
  // generated config adds RESOLUTION only — it does not touch the test file, the CLI reporter, or
  // the CLI --root. Returns the generated config's rel path.
  const base = baseConfigRel ?? detectRunnerConfig(repoRoot, [
    "vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cjs",
    "vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs", "vite.config.cjs"
  ]);
  const aliasExpr = vitestAliasArrayExpr(aliases);
  const allowExpr = JSON.stringify([monoRoot, repoRoot]);
  let source;
  if (base) {
    const baseSpecifier = `./${base.split(path.sep).join("/")}`;
    source = [
      `import { mergeConfig } from "vitest/config";`,
      `import base from ${JSON.stringify(baseSpecifier)};`,
      `const aliasConfig = { resolve: { alias: ${aliasExpr} }, server: { fs: { allow: ${allowExpr} } } };`,
      `export default typeof base === "function"`,
      `  ? async env => mergeConfig((await base(env)) ?? {}, aliasConfig)`,
      `  : mergeConfig(base ?? {}, aliasConfig);`,
      ``
    ].join("\n");
  } else {
    source = `export default { resolve: { alias: ${aliasExpr} }, server: { fs: { allow: ${allowExpr} } } };\n`;
  }
  writeFileSync(path.join(repoRoot, GENERATED_VITEST_CONFIG), source);
  return GENERATED_VITEST_CONFIG;
}

function jestModuleNameMapperExpr(aliases) {
  const entries = aliases.map(alias => {
    const key = alias.star
      ? `^${escapeRegexLiteral(alias.key.replace(/\/\*$/, ""))}/(.*)$`
      : `^${escapeRegexLiteral(alias.key)}$`;
    const value = alias.star
      ? `${alias.replacement.split(path.sep).join("/")}/$1`
      : alias.replacement.split(path.sep).join("/");
    return `${JSON.stringify(key)}: ${JSON.stringify(value)}`;
  });
  return `{ ${entries.join(", ")} }`;
}

function writeJestAliasConfig(repoRoot, baseConfigRel, aliases) {
  // Extend the detected jest config's moduleNameMapper. Only require-loadable base shapes
  // (.js/.cjs/.json, package.json `jest` field, or no base) are merged cleanly; a .ts/.mjs base
  // isn't cleanly requireable here, so injection is SKIPPED (→ honest unrunnable) rather than
  // clobber the repo config. Returns the generated config's rel path, or null when skipped.
  let base = baseConfigRel;
  let usePackageField = false;
  if (!base) {
    const configFile = detectRunnerConfig(repoRoot, ["jest.config.js", "jest.config.cjs", "jest.config.json", "jest.config.ts", "jest.config.mts", "jest.config.cts", "jest.config.mjs"]);
    if (configFile) {
      base = configFile;
    } else if (existsSync(path.join(repoRoot, "package.json")) && readPackageJson(repoRoot)?.jest) {
      base = "package.json";
      usePackageField = true;
    }
  }
  if (base && !usePackageField && !/\.(?:js|cjs|json)$/.test(base)) {
    return null;
  }
  const mapperExpr = jestModuleNameMapperExpr(aliases);
  const lines = [];
  if (usePackageField) {
    lines.push(`const resolved = require("./package.json").jest || {};`);
  } else if (base) {
    const baseSpecifier = `./${base.split(path.sep).join("/")}`;
    lines.push(`const loaded = require(${JSON.stringify(baseSpecifier)});`);
    lines.push(`const resolved = (loaded && loaded.default) || loaded || {};`);
  } else {
    lines.push(`const resolved = {};`);
  }
  const rootDir = base ? `resolved.rootDir` : JSON.stringify(repoRoot);
  lines.push(
    `module.exports = { ...resolved, rootDir: ${rootDir}${base ? ` || ${JSON.stringify(repoRoot)}` : ""}, ` +
    `moduleNameMapper: { ...(resolved.moduleNameMapper || {}), ...${mapperExpr} } };`
  );
  writeFileSync(path.join(repoRoot, GENERATED_JEST_CONFIG), `${lines.join("\n")}\n`);
  return GENERATED_JEST_CONFIG;
}

function mochaTsconfigPaths(aliases, cwd) {
  const paths = {};
  for (const alias of aliases) {
    const key = alias.key;
    const rel = path.relative(cwd, alias.replacement).split(path.sep).join("/");
    const target = rel.startsWith(".") ? rel : `./${rel}`;
    paths[key] = [alias.star ? `${target.replace(/\/$/, "")}/*` : target];
  }
  return paths;
}

function writeMochaAliasTsconfig(repoRoot, monoRoot, aliases) {
  const cwd = monoRoot ?? repoRoot;
  const baseAbs = [path.join(cwd, "tsconfig.json"), path.join(repoRoot, "tsconfig.json")].find(isRealFile);
  const base = baseAbs ? (readTsconfigObject(baseAbs) ?? {}) : {};
  const compilerOptions = {
    ...(base.compilerOptions ?? {}),
    baseUrl: ".",
    paths: {
      ...(base.compilerOptions?.paths ?? {}),
      ...mochaTsconfigPaths(aliases, cwd)
    }
  };
  const generated = { ...base, compilerOptions };
  const out = path.join(cwd, GENERATED_MOCHA_TSCONFIG);
  writeFileSync(out, `${JSON.stringify(generated, null, 2)}\n`);
  return out;
}

function runVitest({ repoRoot, monoRoot, testRel, vitestBin, vitestConfigRel, timeoutMs, testEnv, aliases, reachFile }) {
  assertRunnerBin("vitest", vitestBin);
  const started = performance.now();
  const reportPath = path.join(repoRoot, `.opro-dynamic-proof-report-${process.pid}-${Date.now()}.json`);
  const configRel = aliases && aliases.length > 0
    ? writeVitestAliasConfig(repoRoot, monoRoot, vitestConfigRel, aliases)
    : vitestConfigRel;
  const vitestArgs = [vitestBin, "run", testRel, "--root", repoRoot, `--reporter=${dynamicProofReporterPath()}`];
  if (configRel) {
    vitestArgs.push("--config", path.join(repoRoot, configRel));
  }
  const result = spawnSync(process.execPath, vitestArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: timeoutMs,
    env: sanitizedEnv({ ...testEnv, OPRO_DYNAMIC_PROOF_REPORT: reportPath, ...reachEnv(reachFile) })
  });
  const elapsedMs = Math.round(performance.now() - started);
  const report = existsSync(reportPath) ? parseVitestJsonReport(readFileSync(reportPath, "utf8")) : null;
  rmSync(reportPath, { force: true });
  return {
    exitCode: result.status ?? 1,
    signal: result.signal ?? null,
    timedOut: Boolean(result.error && result.error.code === "ETIMEDOUT"),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    report,
    elapsedMs,
    cwd: repoRoot
  };
}

// Jest runs ES modules only when Node is started with --experimental-vm-modules. A package that needs it says
// so in its own scripts (`node --experimental-vm-modules …jest`, or the same flag in NODE_OPTIONS beside jest).
// The proof then starts Jest the same way. No other flag is ever taken from a script.
const JEST_VM_MODULES_FLAG = "--experimental-vm-modules";
function jestNodeFlags(repoRoot, testEnv) {
  if (String(testEnv?.NODE_OPTIONS ?? "").split(/\s+/).includes(JEST_VM_MODULES_FLAG)) {
    return [];
  }
  const scripts = readPackageJson(repoRoot)?.scripts;
  if (!scripts || typeof scripts !== "object") {
    return [];
  }
  const asksForIt = Object.values(scripts).some(script =>
    typeof script === "string" && /\bjest\b/.test(script) && script.split(/[\s"'=]+/).includes(JEST_VM_MODULES_FLAG));
  return asksForIt ? [JEST_VM_MODULES_FLAG] : [];
}

function runJest({ repoRoot, testRel, jestBin, jestConfigRel, timeoutMs, testEnv, aliases, reachFile }) {
  assertRunnerBin("jest", jestBin);
  const started = performance.now();
  const reportPath = path.join(repoRoot, `.opro-dynamic-proof-report-${process.pid}-${Date.now()}.json`);
  const generatedConfig = aliases && aliases.length > 0
    ? writeJestAliasConfig(repoRoot, jestConfigRel, aliases)
    : null;
  const jestArgs = [
    ...jestNodeFlags(repoRoot, testEnv),
    jestBin,
    "--runTestsByPath",
    testRel,
    "--runInBand",
    "--no-coverage",
    `--reporters=${dynamicProofJestReporterPath()}`
  ];
  if (generatedConfig) {
    jestArgs.push("--config", path.join(repoRoot, generatedConfig));
  } else if (jestConfigRel) {
    jestArgs.push("--config", path.join(repoRoot, jestConfigRel));
  } else {
    jestArgs.push("--rootDir", repoRoot);
  }
  const result = spawnSync(process.execPath, jestArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: timeoutMs,
    env: sanitizedEnv({ ...testEnv, OPRO_DYNAMIC_PROOF_REPORT: reportPath, ...reachEnv(reachFile) })
  });
  const elapsedMs = Math.round(performance.now() - started);
  const report = existsSync(reportPath) ? parseVitestJsonReport(readFileSync(reportPath, "utf8")) : null;
  rmSync(reportPath, { force: true });
  return {
    exitCode: result.status ?? 1,
    signal: result.signal ?? null,
    timedOut: Boolean(result.error && result.error.code === "ETIMEDOUT"),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    report,
    elapsedMs,
    cwd: repoRoot
  };
}

function runMocha({ repoRoot, monoRoot, testRel, mochaBin, timeoutMs, testEnv, aliases, reachFile }) {
  assertRunnerBin("mocha", mochaBin);
  const started = performance.now();
  const cwd = monoRoot ?? repoRoot;
  const testArg = path.relative(cwd, path.join(repoRoot, testRel)).split(path.sep).join("/");
  const reportPath = path.join(cwd, `.opro-dynamic-proof-report-${process.pid}-${Date.now()}.json`);
  const generatedTsconfig = aliases && aliases.length > 0 ? writeMochaAliasTsconfig(repoRoot, monoRoot, aliases) : null;
  const preferTsExts = /\.[cm]?tsx?$/.test(testRel);
  const mochaArgs = [];
  if (/\.[cm]?tsx?$/.test(testRel)) {
    mochaArgs.push("--loader", "ts-node/esm");
  }
  mochaArgs.push(
    mochaBin,
    testArg,
    "--reporter",
    dynamicProofMochaReporterPath(),
    "--timeout",
    String(timeoutMs),
    "--no-color"
  );
  const result = spawnSync(process.execPath, mochaArgs, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: sanitizedEnv({
      ...testEnv,
      OPRO_DYNAMIC_PROOF_REPORT: reportPath,
      ...(preferTsExts ? { TS_NODE_PREFER_TS_EXTS: "true" } : {}),
      ...(generatedTsconfig ? { TS_NODE_PROJECT: generatedTsconfig, TS_CONFIG_PATHS_PROJECT: generatedTsconfig } : {}),
      ...reachEnv(reachFile)
    })
  });
  const elapsedMs = Math.round(performance.now() - started);
  const report = existsSync(reportPath) ? parseVitestJsonReport(readFileSync(reportPath, "utf8")) : parseVitestJsonReport(result.stdout ?? "");
  rmSync(reportPath, { force: true });
  return {
    exitCode: result.status ?? 1,
    signal: result.signal ?? null,
    timedOut: Boolean(result.error && result.error.code === "ETIMEDOUT"),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    report,
    elapsedMs,
    cwd
  };
}

const NO_RUNNER_FOUND = "no supported test runner found";

function nodeTestReporterPath() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(scriptDir, "node-test-reporter.mjs");
}

// The project's own tsx, as the module `node --import` loads: found from the package upward (a workspace
// keeps it at its root). Null when it is not installed.
function tsxImportEntry(fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const pkgFile = path.join(dir, "node_modules", "tsx", "package.json");
    if (existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
        let entry = pkg.exports?.["."] ?? null;
        for (let depth = 0; depth < 4 && entry && typeof entry === "object"; depth += 1) {
          entry = entry.import ?? entry.default;
        }
        if (typeof entry === "string" && existsSync(path.join(path.dirname(pkgFile), entry))) {
          return pathToFileURL(path.join(path.dirname(pkgFile), entry)).href;
        }
      } catch {
        return null;
      }
      return null;
    }
    if (path.dirname(dir) === dir) {
      return null;
    }
  }
}

// `node --test` on the one test file: the file runs in a process of its own and the reporter in the
// parent. TypeScript is loaded by the project's own tsx when its test script uses tsx or the test
// file is TypeScript; nothing else is added to the command.
function runNodeTest({ repoRoot, sourceRoot, testRel, timeoutMs, testEnv, reachFile }) {
  const started = performance.now();
  const reportPath = path.join(repoRoot, `.opro-dynamic-proof-report-${process.pid}-${Date.now()}.json`);
  const pkgs = [readPackageJson(sourceRoot), readPackageJson(repoRoot)];
  const wantsTsx = /\.[cm]?tsx?$/.test(testRel) || pkgs.some(pkg => /(?:^|[\s&;|("'/])tsx(?:$|[\s"';&|)])/.test(testScriptOf(pkg)));
  const nodeArgs = [];
  if (wantsTsx) {
    const entry = tsxImportEntry(sourceRoot) ?? tsxImportEntry(repoRoot);
    if (!entry) {
      throw new Error(`node:test runner binary not found: tsx is not installed, and ${testRel} needs it to load under node --test`);
    }
    nodeArgs.push("--import", entry);
  }
  nodeArgs.push("--test", `--test-reporter=${nodeTestReporterPath()}`, "--test-reporter-destination=stdout", testRel);
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: timeoutMs,
    env: sanitizedEnv({ ...testEnv, OPRO_DYNAMIC_PROOF_REPORT: reportPath, ...reachEnv(reachFile) })
  });
  const elapsedMs = Math.round(performance.now() - started);
  const report = existsSync(reportPath) ? parseVitestJsonReport(readFileSync(reportPath, "utf8")) : null;
  rmSync(reportPath, { force: true });
  return {
    exitCode: result.status ?? 1,
    signal: result.signal ?? null,
    timedOut: Boolean(result.error && result.error.code === "ETIMEDOUT"),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    report,
    elapsedMs,
    cwd: repoRoot
  };
}

function runTest({ runner, repoRoot, sourceRoot = repoRoot, monoRoot, testRel, vitestBin, jestBin, mochaBin, vitestConfigRel, jestConfigRel, timeoutMs, testEnv, aliases, reachFile = null }) {
  if (runner === "node:test") {
    return runNodeTest({ repoRoot, sourceRoot, testRel, timeoutMs, testEnv, reachFile });
  }
  if (runner === "vitest") {
    return runVitest({ repoRoot, monoRoot, testRel, vitestBin, vitestConfigRel, timeoutMs, testEnv, aliases, reachFile });
  }
  if (runner === "jest") {
    return runJest({ repoRoot, testRel, jestBin, jestConfigRel, timeoutMs, testEnv, aliases, reachFile });
  }
  if (runner === "mocha") {
    return runMocha({ repoRoot, monoRoot, testRel, mochaBin, timeoutMs, testEnv, aliases, reachFile });
  }
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: NO_RUNNER_FOUND,
    report: null,
    elapsedMs: 0,
    cwd: repoRoot
  };
}

function parseVitestJsonReport(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function stackFrames(message) {
  return String(message).split("\n").slice(1).filter(line => /^\s+at\s+/.test(line));
}

function parseStackFrame(frame) {
  const trimmed = frame.trim();
  const match = /(?:\()?(.*?):(\d+):(\d+)\)?$/.exec(trimmed);
  if (!match) {
    return null;
  }
  let file = match[1].replace(/^at\s+/, "").trim();
  const paren = file.lastIndexOf("(");
  if (paren !== -1) {
    file = file.slice(paren + 1);
  }
  if (file.startsWith("file://")) {
    file = fileURLToPath(file);
  }
  return {
    file,
    line: Number(match[2]),
    column: Number(match[3])
  };
}

function lineHasAssertion(sourceLines, lineNumber) {
  const index = lineNumber - 1;
  const window = sourceLines.slice(Math.max(0, index - 2), index + 1).join("\n");
  return /\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(/.test(window);
}

function lineIsInsideLifecycleHook(sourceLines, lineNumber) {
  const index = lineNumber - 1;
  if (index < 0 || index >= sourceLines.length) {
    return false;
  }
  const start = Math.max(0, index - 30);
  let nearestHook = -1;
  let nearestTest = -1;
  for (let i = start; i <= index; i += 1) {
    const line = sourceLines[i] ?? "";
    if (/\b(?:beforeAll|beforeEach|afterAll|afterEach)\s*\(/.test(line)) {
      nearestHook = i;
    }
    if (/\b(?:it|test)\s*(?:\.\w+)?\s*\(/.test(line)) {
      nearestTest = i;
    }
  }
  return nearestHook !== -1 && nearestHook > nearestTest;
}

function hasStructuredMatcherSignal(detail) {
  return hasVitestMatcherSignal(detail) || hasJestMatcherSignal(detail) || hasMochaAssertionSignal(detail);
}

function hasVitestMatcherSignal(detail) {
  return detail?.name === "AssertionError"
    && Object.prototype.hasOwnProperty.call(detail, "actual")
    && Object.prototype.hasOwnProperty.call(detail, "expected")
    && typeof detail.operator === "string"
    && detail.showDiff === true
    && detail.ok === false
    && typeof detail.diff === "string";
}

function hasJestMatcherSignal(detail) {
  const matcherResult = detail?.matcherResult;
  if (!matcherResult || typeof matcherResult !== "object") {
    return false;
  }
  const errorName = detail.name ?? detail.constructorName ?? "";
  return /^(|Object|Error|JestAssertionError)$/.test(errorName)
    && Object.prototype.hasOwnProperty.call(matcherResult, "actual")
    && Object.prototype.hasOwnProperty.call(matcherResult, "expected")
    && matcherResult.pass === false;
}

function hasMochaAssertionSignal(detail) {
  const errorName = detail?.name ?? detail?.constructorName ?? "";
  return errorName === "AssertionError"
    && Object.prototype.hasOwnProperty.call(detail, "actual")
    && Object.prototype.hasOwnProperty.call(detail, "expected")
    && (
      typeof detail.operator === "string"
      || detail.showDiff === true
      || typeof detail.generatedMessage === "boolean"
      || detail.code === "ERR_ASSERTION"
    );
}

function hasJestLegacyMessageSignal(message) {
  return /^Error: expect\(/.test(String(message).split("\n", 1)[0] ?? "");
}

function canonicalPath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function resolveFrameFile(file, frameRoot) {
  if (path.isAbsolute(file)) {
    return file;
  }
  return path.resolve(frameRoot, file);
}

function isAssertionFailureMessage(message, detail, testRel, repoRoot, frameRoot) {
  if (!hasStructuredMatcherSignal(detail) && !hasJestLegacyMessageSignal(message)) {
    return false;
  }
  const text = String(message);
  const firstLine = text.split("\n", 1)[0] ?? "";
  if (!/^AssertionError(?:\b|:|\s+\[)/.test(firstLine) && !/^(Error|JestAssertionError):/.test(firstLine)) {
    return false;
  }
  const testAbs = path.resolve(repoRoot, testRel);
  const sourceLines = readFileSync(testAbs, "utf8").split(/\r?\n/);
  return stackFrames(text).some(rawFrame => {
    const frame = parseStackFrame(rawFrame);
    return frame
      && canonicalPath(resolveFrameFile(frame.file, frameRoot)) === canonicalPath(testAbs)
      && !lineIsInsideLifecycleHook(sourceLines, frame.line)
      && lineHasAssertion(sourceLines, frame.line);
  });
}

function assertionIdentity(assertion) {
  const fullName = typeof assertion?.fullName === "string" ? assertion.fullName.trim() : "";
  if (fullName) {
    return fullName;
  }
  const title = typeof assertion?.title === "string" ? assertion.title.trim() : "";
  const ancestors = Array.isArray(assertion?.ancestorTitles)
    ? assertion.ancestorTitles.filter(item => typeof item === "string" && item.trim()).map(item => item.trim())
    : [];
  return [...ancestors, title].filter(Boolean).join(" ");
}

function uniquelyPassedAssertionIdentities(run) {
  const counts = new Map();
  const passed = new Set();
  const results = Array.isArray(run.report?.testResults) ? run.report.testResults : [];
  for (const suite of results) {
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    for (const assertion of assertions) {
      const id = assertionIdentity(assertion);
      if (!id) {
        continue;
      }
      counts.set(id, (counts.get(id) ?? 0) + 1);
      if (assertion.status !== "passed") {
        continue;
      }
      passed.add(id);
    }
  }
  const ids = new Set();
  for (const id of passed) {
    if (counts.get(id) === 1) {
      ids.add(id);
    }
  }
  return ids;
}

function isAssertionFailure(run, testRel, repoRoot, baselineRun = null) {
  const baselinePassedIds = baselineRun ? uniquelyPassedAssertionIdentities(baselineRun) : null;
  const results = Array.isArray(run.report?.testResults) ? run.report.testResults : [];
  for (const suite of results) {
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    for (const assertion of assertions) {
      if (assertion.status !== "failed") {
        continue;
      }
      if (assertion.failurePhase === "hook") {
        continue;
      }
      if (baselinePassedIds) {
        const id = assertionIdentity(assertion);
        if (!id || !baselinePassedIds.has(id)) {
          continue;
        }
      }
      const messages = Array.isArray(assertion.failureMessages) ? assertion.failureMessages : [];
      const details = Array.isArray(assertion.failureDetails) ? assertion.failureDetails : [];
      if (messages.some((message, index) => isAssertionFailureMessage(message, details[index], testRel, repoRoot, run.cwd ?? repoRoot))) {
        return true;
      }
    }
  }
  return false;
}

function failureSummary(run) {
  // A run that passed has nothing to explain: a warning it printed is not a failure.
  if (run.exitCode === 0 && !run.timedOut) {
    return null;
  }
  const results = Array.isArray(run.report?.testResults) ? run.report.testResults : [];
  for (const suite of results) {
    if (typeof suite.message === "string" && suite.message.trim()) {
      return redactSecrets(pickReportableFailureLine(suite.message));
    }
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    for (const assertion of assertions) {
      const messages = Array.isArray(assertion.failureMessages) ? assertion.failureMessages : [];
      const message = messages.find(item => typeof item === "string" && item.trim());
      if (message) {
        return redactSecrets(pickReportableFailureLine(message));
      }
    }
  }
  const stderr = String(run.stderr ?? "").trim();
  if (stderr) {
    return redactSecrets(pickReportableFailureLine(stderr));
  }
  return null;
}

function redactSecrets(text) {
  return String(text)
    .replace(/([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|SECRET[_-]?KEY|PASSPHRASE|CREDENTIAL|PIN|AUTH|COOKIE|SESSION)[A-Z0-9_]*=)[^\s'"]+/gi, "$1[REDACTED]")
    .replace(/(:\/\/[^:/@\s]+:)[^@/\s]+(@)/g, "$1[REDACTED]$2")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, "$1[REDACTED]");
}

// Tests that ran to a pass or a failure, from the runner's report; null when there is no report to count.
// Skipped and pending tests did not run.
function executedTestCount(run) {
  if (!Array.isArray(run.report?.testResults)) {
    return null;
  }
  let executed = 0;
  for (const suite of run.report.testResults) {
    for (const assertion of Array.isArray(suite.assertionResults) ? suite.assertionResults : []) {
      if (assertion.status === "passed" || (assertion.status === "failed" && assertion.failurePhase !== "hook")) {
        executed += 1;
      }
    }
  }
  return executed;
}

function classify({ baseline, mutant, testRel, repoRoot, reach = null, method = "the function" }) {
  if (baseline.exitCode !== 0 || baseline.timedOut) {
    return {
      status: "unrunnable",
      proven: false,
      // Nothing was run when no runner could be told: say that, not that a test failed.
      reason: baseline.stderr === NO_RUNNER_FOUND ? `${NO_RUNNER_FOUND} for ${testRel} (this proof runs Jest, Vitest, Mocha and node:test)` : "baseline test did not pass"
    };
  }
  // A clean exit in which no test ran, or that left no report to show what ran (a process.exit in a hook
  // ends the run before the reporter's last word), says nothing about the mutant: never "survived".
  const baselineRan = executedTestCount(baseline);
  const mutantRan = mutant.exitCode === 0 && !mutant.timedOut ? executedTestCount(mutant) : 1;
  if (baselineRan === null || mutantRan === null) {
    return {
      status: "unrunnable",
      proven: false,
      reason: "the test runner left no report"
    };
  }
  if (baselineRan === 0 || mutantRan === 0) {
    return {
      status: "unrunnable",
      proven: false,
      reason: "no test executed"
    };
  }
  if (mutant.exitCode === 0 && !mutant.timedOut) {
    // The test passed on the mutated copy. What that says depends on whether it ran the function.
    if (reach === "ran") {
      return {
        status: "associated_survived",
        proven: false,
        reach,
        reason: "mutated target did not change the test outcome"
      };
    }
    if (reach === "never_ran") {
      return {
        status: "not_exercised",
        proven: false,
        reach,
        reason: `not exercised: this test never runs ${method}`
      };
    }
    return {
      status: "reach_unknown",
      proven: false,
      reach: "unknown",
      reason: `reach unknown: could not check whether this test runs ${method}`
    };
  }
  // A mutant killed by the time limit never counts as caught, even if a report was written first.
  if (mutant.timedOut) {
    return { status: "unrunnable", proven: false, reason: "the mutated code ran past the time limit" };
  }
  if (isAssertionFailure(mutant, testRel, repoRoot, baseline)) {
    return {
      status: "proven",
      proven: true,
      reason: "baseline passed and mutant failed at an assertion"
    };
  }
  // A test file the compiler refused never ran the fault: say that, in place of the general sentence.
  if (faultDidNotCompile(mutant)) {
    return {
      status: "associated_non_assertion_failure",
      proven: false,
      reason: "the fault did not compile under the repository's type check, so no test ran against it"
    };
  }
  return {
    status: "associated_non_assertion_failure",
    proven: false,
    reason: "mutant failed, but not with a trusted assertion failure"
  };
}

// True when every test file in the fault run was refused by the TypeScript compiler (a `TSnnnn` error in the
// file's own load message) and none ran a test. Read from the report only; it never changes proven or not.
function faultDidNotCompile(run) {
  const suites = Array.isArray(run.report?.testResults) ? run.report.testResults : [];
  return suites.length > 0 && suites.every(suite =>
    typeof suite.message === "string" && /\berror TS\d+:/.test(suite.message)
    && !(Array.isArray(suite.assertionResults) && suite.assertionResults.length > 0));
}

// A copy made without --link-node-modules holds the source and no installed packages. When the original run
// then fails because a package or the runner's own config cannot be loaded, the way forward is that flag.
const MISSING_DEPENDENCY_TEXT = /failed to load config|cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|failed to parse the typescript config|failed to resolve import/i;
function missingDependenciesHint(baseline, linkNodeModules) {
  if (linkNodeModules || (baseline.exitCode === 0 && !baseline.timedOut)) {
    return null;
  }
  const text = `${failureSummary(baseline) ?? ""}\n${String(baseline.stderr ?? "").slice(0, 4000)}`;
  return MISSING_DEPENDENCY_TEXT.test(text)
    ? "the copy this proof ran in has no installed packages; if the repository's packages are already installed, run again with --link-node-modules"
    : null;
}

// The nearest folder with a package.json, from `fromDir` up to (never including) `root`. Null when none.
function nearestPackageDir(fromDir, root) {
  for (let dir = fromDir; isInsideDir(root, dir) && dir !== root; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
  }
  return null;
}

// binding === null → today's name search. Otherwise the caller has already checked the binding against
// the checkout file (boundAttempt) and `root` is the real path of the source root.
function runProof(args, root, binding) {
  const testAbs = resolveInside(root, args.test);
  const targetAbs = resolveInside(root, args.target);
  const testRel = path.relative(root, testAbs);
  const targetRel = path.relative(root, targetAbs);
  const vitestConfigRel = args.vitestConfig ? path.relative(root, resolveInside(root, args.vitestConfig)) : null;
  const jestConfigRel = args.jestConfig ? path.relative(root, resolveInside(root, args.jestConfig)) : null;
  const timeoutMs = parseTimeoutMs(args.timeoutMs);
  const replacementBody = binding?.edit ? null : buildReplacementBody(args.replacement, args.replacementMode);
  const testEnv = parseTestEnv(args.testEnv);
  const workspaceRoot = detectWorkspaceRoot(root);
  const runner = detectRunner(root, { ...args, workspaceRoot, testAbs });
  // A workspace often declares its test runner in each package and not at the root. When the given root
  // names no runner, the proof runs from the nearest package that holds both the test and the target and
  // does name one, exactly as if it had been started there, and the result says which package that was.
  if (runner === "unknown" && args.runner === "auto" && !args.packageRootTried) {
    const packageRoot = nearestPackageDir(path.dirname(testAbs), root);
    if (packageRoot && isInsideDir(packageRoot, targetAbs)
      && detectRunner(packageRoot, { ...args, workspaceRoot: detectWorkspaceRoot(packageRoot), testAbs }) !== "unknown") {
      const output = runProof({
        ...args,
        packageRootTried: true,
        test: testAbs,
        target: targetAbs,
        ...(args.vitestConfig ? { vitestConfig: resolveInside(root, args.vitestConfig) } : {}),
        ...(args.jestConfig ? { jestConfig: resolveInside(root, args.jestConfig) } : {})
      }, packageRoot, binding);
      return { ...output, packageRoot: path.relative(root, packageRoot).split(path.sep).join("/") };
    }
  }
  const vitestBin = args.vitestBin ? path.resolve(args.vitestBin) : defaultVitestBin(root, workspaceRoot);
  const jestBin = args.jestBin ? path.resolve(args.jestBin) : defaultJestBin(root, workspaceRoot);
  const mochaBin = args.mochaBin ? path.resolve(args.mochaBin) : defaultMochaBin(root, workspaceRoot);

  const buildArgv = parseBuildArgv(args.buildJson);
  const buildTimeoutMs = args.buildTimeoutMs === undefined ? DEFAULT_BUILD_TIMEOUT_MS : parseTimeoutMs(args.buildTimeoutMs);
  const baselineCopy = copyFixtureRoot(root, "baseline", { linkNodeModules: args.linkNodeModules, workspaceRoot });
  let mutantCopy;
  try {
    mutantCopy = copyFixtureRoot(root, "mutant", { linkNodeModules: args.linkNodeModules, workspaceRoot });
  } catch (error) {
    rmSync(baselineCopy.tmpRoot, { recursive: true, force: true });
    throw error;
  }
  try {
    // A named build runs in each copy before its test: the original as it is, the other after the fault.
    const buildTimes = buildArgv ? { command: buildArgv, baseline_ms: runBuildInCopy(buildArgv, baselineCopy.repoRoot, buildTimeoutMs, "original"), mutant_ms: null } : null;
    const baseline = runTest({ runner, sourceRoot: root, repoRoot: baselineCopy.repoRoot, monoRoot: baselineCopy.monoRoot, testRel, vitestBin, jestBin, mochaBin, vitestConfigRel, jestConfigRel, timeoutMs, testEnv, aliases: baselineCopy.aliases });
    let boundPlan = null;
    // An exact edit keeps a function's own code, so a marker has no body to open; it carries none.
    const marked = !binding?.edit && REACH_MARKER_ON;
    if (binding) {
      boundPlan = mutateBound(path.join(mutantCopy.repoRoot, targetRel), { tmpRoot: mutantCopy.tmpRoot, checkoutAbs: targetAbs }, binding, replacementBody, marked);
    } else {
      mutateMethod(path.join(mutantCopy.repoRoot, targetRel), args.method, replacementBody, marked, targetRel);
    }
    if (buildArgv) buildTimes.mutant_ms = runBuildInCopy(buildArgv, mutantCopy.repoRoot, buildTimeoutMs, "faulty");
    // The reach file lives beside the copy, never inside the repository the test sees.
    const editMarked = Boolean(binding?.edit && binding.editMarks && REACH_MARKER_ON);
    const reachFile = marked || editMarked ? createReachFile(mutantCopy.tmpRoot) : null;
    const mutant = runTest({ runner, sourceRoot: root, repoRoot: mutantCopy.repoRoot, monoRoot: mutantCopy.monoRoot, testRel, vitestBin, jestBin, mochaBin, vitestConfigRel, jestConfigRel, timeoutMs, testEnv, aliases: mutantCopy.aliases, reachFile });
    // For an exact edit the marks say which functions ran; the edited function's own mark is its reach.
    const reached = editMarked ? readEditMarks(reachFile, testAbs, binding) : null;
    const reach = marked ? readReach(reachFile, testAbs) : (reached?.edited ?? null);
    const verdict = classify({ baseline, mutant, testRel, repoRoot: mutantCopy.repoRoot, reach, method: args.method });
    const hint = missingDependenciesHint(baseline, args.linkNodeModules);
    return {
      ...verdict,
      ...(reached ? { reached } : {}),
      ...(hint ? { hint } : {}),
      ...(buildTimes ? { build: buildTimes } : {}),
      runner,
      replacementMode: args.replacementMode,
      vitestConfig: vitestConfigRel,
      jestConfig: jestConfigRel,
      testEnv: Object.keys(testEnv).sort(),
      test: testRel,
      target: targetRel,
      method: args.method,
      baseline: {
        exitCode: baseline.exitCode,
        timedOut: baseline.timedOut,
        elapsedMs: baseline.elapsedMs,
        failureSummary: failureSummary(baseline)
      },
      mutant: {
        exitCode: mutant.exitCode,
        timedOut: mutant.timedOut,
        elapsedMs: mutant.elapsedMs,
        assertionFailure: !mutant.timedOut && isAssertionFailure(mutant, testRel, mutantCopy.repoRoot, baseline),
        failureSummary: failureSummary(mutant)
      },
      medianProofMs: Math.round((baseline.elapsedMs + mutant.elapsedMs) / 2),
      timeoutMs,
      ...(boundPlan ? { bound: boundSummary(binding, boundPlan) } : {})
    };
  } finally {
    rmSync(baselineCopy.tmpRoot, { recursive: true, force: true });
    rmSync(mutantCopy.tmpRoot, { recursive: true, force: true });
  }
}

// Everything a bound run does before a copy exists. Each check reads; none writes.
function boundAttempt(args, binding, givenRoot) {
  // A linked source root is refused, and the root is resolved to its real path before any copy: copying a
  // linked root yields a link back to the checkout, and the "copy" would be the checkout itself.
  // A bound member refuses a linked root, as before. A position-routed function resolves it, as the search
  // by name it replaces did: the copy is made from the real folder, never through the link.
  if (lstatSync(givenRoot).isSymbolicLink() && binding.route !== "position") {
    throw new BoundRefusal("symlinked_target", "the source root is a symbolic link");
  }
  const root = realpathSync(givenRoot);
  const targetAbs = insideOrRefuse(root, args.target, "--target");
  if (realpathSync(targetAbs) !== targetAbs) {
    throw new BoundRefusal("symlinked_target", `${args.target} is reached through a symbolic link`);
  }
  let replacementBody = null;
  if (!binding.edit) {
    try {
      replacementBody = buildReplacementBody(args.replacement, args.replacementMode);
    } catch (error) {
      throw new BoundRefusal("invalid_binding", error instanceof Error ? error.message : String(error));
    }
  }
  const plan = planBoundMutation(readFileSync(targetAbs), binding, replacementBody, REACH_MARKER_ON, isTypeScriptFile(targetAbs));
  if (args.prepare !== undefined) {
    return prepareCopies(args, root, targetAbs, binding, replacementBody);
  }
  if (!args.preview) {
    insideOrRefuse(root, args.test, "--test");
    return runProof(args, root, binding);
  }
  const targetRel = path.relative(root, targetAbs);
  return {
    status: "preview",
    proven: false,
    reason: "preview only: no test was run and nothing was written",
    replacementMode: args.replacementMode,
    target: targetRel,
    method: args.method,
    bound: boundSummary(binding, plan),
    diff: unifiedDiff(targetRel, plan.original.toString("utf8"), plan.mutated.toString("utf8"))
  };
}

// The original and the mutated copy, side by side under the caller's empty folder, and nothing run. The
// caller runs the tests (in its own boundary) and removes the folder. node_modules is never copied or
// linked: the caller decides how dependencies are reached.
function prepareCopies(args, root, targetAbs, binding, replacementBody) {
  const parent = path.resolve(args.prepare);
  if (!existsSync(parent) || !lstatSync(parent).isDirectory() || lstatSync(parent).isSymbolicLink() || readdirSync(parent).length > 0) {
    throw new BoundRefusal("invalid_binding", "--prepare must name an existing, empty, real folder");
  }
  if (isInsideDir(root, realpathSync(parent))) {
    throw new BoundRefusal("write_outside_copy", "--prepare must not be inside the source root");
  }
  const targetRel = path.relative(root, targetAbs);
  const original = copyTrackedSnapshot(root, parent, "original");
  const mutant = copyTrackedSnapshot(root, parent, "mutant");
  const plan = mutateBound(path.join(mutant.repoRoot, targetRel), { tmpRoot: mutant.tmpRoot, checkoutAbs: targetAbs }, binding, replacementBody);
  return {
    status: "prepared",
    proven: false,
    reason: "copies prepared: no test was run",
    target: targetRel,
    method: args.method,
    bound: boundSummary(binding, plan),
    diff: unifiedDiff(targetRel, plan.original.toString("utf8"), plan.mutated.toString("utf8")),
    copies: {
      original: { root: original.repoRoot, mono: original.monoRoot },
      mutant: { root: mutant.repoRoot, mono: mutant.monoRoot },
      skipped: original.skipped
    }
  };
}

// The pinned snapshot: the files HEAD records under the source root, read from git's object store, never
// from the working tree. An untracked file (a .env, a local .npmrc) never reaches a copy, and an edit made
// in the checkout while the run is going cannot make the two copies differ. Symbolic links and submodules
// are not written; they are listed so the caller can tell a selected file that is missing.
function copyTrackedSnapshot(root, parentDir, label) {
  const dir = mkdtempSync(path.join(parentDir, `opro-dynamic-proof-${label}-`));
  const git = (args, input) => spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", root, ...args], { input, maxBuffer: 1024 * 1024 * 1024 });
  const prefixRun = git(["rev-parse", "--show-prefix"]);
  const tree = prefixRun.status === 0 ? git(["ls-tree", "-r", "-z", "--full-name", "HEAD", "--", "."]) : prefixRun;
  if (prefixRun.status !== 0 || tree.status !== 0) {
    throw new BoundRefusal("invalid_binding", "--prepare needs the source root inside a git checkout with a HEAD commit");
  }
  const prefix = prefixRun.stdout.toString("utf8").trim();
  const entries = tree.stdout.toString("utf8").split("\0").filter(Boolean).map(line => {
    const tab = line.indexOf("\t");
    const [mode, type, sha] = line.slice(0, tab).split(" ");
    return { mode, type, sha, file: line.slice(tab + 1) };
  });
  const blobs = entries.filter(entry => entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"));
  const skipped = entries.filter(entry => !blobs.includes(entry)).map(entry => entry.file.slice(prefix.length));
  const batch = blobs.length > 0 ? git(["cat-file", "--batch"], `${blobs.map(entry => entry.sha).join("\n")}\n`) : { status: 0, stdout: Buffer.alloc(0) };
  if (batch.status !== 0) {
    throw new BoundRefusal("invalid_binding", "git could not read the snapshot's files");
  }
  let at = 0;
  for (const entry of blobs) {
    const lineEnd = batch.stdout.indexOf(0x0a, at);
    const [sha, type, size] = batch.stdout.subarray(at, lineEnd).toString("utf8").split(" ");
    const length = Number(size);
    if (sha !== entry.sha || type !== "blob" || !Number.isSafeInteger(length)) {
      throw new BoundRefusal("invalid_binding", "git returned an object the snapshot did not ask for");
    }
    const rel = entry.file.slice(prefix.length);
    if (!entry.file.startsWith(prefix) || rel === "" || path.isAbsolute(rel) || rel.split("/").includes("..")) {
      throw new BoundRefusal("invalid_binding", `the snapshot lists a path outside the source root: ${entry.file}`);
    }
    const dest = path.join(dir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, batch.stdout.subarray(lineEnd + 1, lineEnd + 1 + length), { mode: entry.mode === "100755" ? 0o755 : 0o644 });
    at = lineEnd + 1 + length + 1;
  }
  return { tmpRoot: dir, repoRoot: dir, monoRoot: dir, skipped };
}

// On the bound path a path the caller named wrongly is a refusal like any other: named, and JSON when asked for.
function insideOrRefuse(root, relOrAbs, flag) {
  try {
    return resolveInside(root, relOrAbs);
  } catch {
    throw new BoundRefusal("invalid_binding", `${flag} ${relOrAbs} is outside the source root`);
  }
}

function runBound(args, binding) {
  const givenRoot = path.resolve(args.root);
  if (!existsSync(givenRoot)) {
    throw new BoundRefusal("invalid_binding", "--root does not exist");
  }
  const checkoutAbs = insideOrRefuse(givenRoot, args.target, "--target");
  // Read before anything else: "the checkout is unchanged" is measured against this hash.
  let before = null;
  try {
    before = sha256Hex(readFileSync(checkoutAbs));
  } catch {
    throw new BoundRefusal("invalid_binding", `--target ${args.target} is not a file that can be read in the source root`);
  }
  let output = null;
  let failure = null;
  try {
    output = boundAttempt(args, binding, givenRoot);
  } catch (error) {
    failure = error;
  }
  // After every attempt, including errors, the checkout file is hashed again.
  let after = null;
  try {
    after = sha256Hex(readFileSync(checkoutAbs));
  } catch {
    after = null;
  }
  if (after !== before) {
    throw new BoundRefusal("checkout_modified", `${args.target} changed in the source checkout during the run`);
  }
  if (failure) {
    throw failure;
  }
  return { ...output, checkout: { sha256: before, unchanged: true } };
}

// The name search's source root. A root that is itself a symbolic link is resolved to its real path before
// any copy: copying a linked root yields a link back to the checkout, and the mutation would be written
// into the user's own file. Every other root, one under a linked parent folder included, is used as given.
function nameSearchRoot(givenRoot) {
  let linked = false;
  try {
    linked = lstatSync(givenRoot).isSymbolicLink();
  } catch {
    linked = false;
  }
  return linked ? realpathSync(givenRoot) : givenRoot;
}

// A wrong command line is the only error that prints the usage text. Anything that goes wrong
// later (a function that cannot be found, a missing runner) prints its own cause, on one line.
class UsageError extends Error {}

function parseArgsOrUsage(argv) {
  try {
    return parseArgs(argv);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function main() {
  const args = parseArgsOrUsage(process.argv.slice(2));
  const binding = parseBinding(args);
  if (args.preview && !binding) {
    throw new BoundRefusal("preview_requires_bound", "--preview needs the --bound-* arguments; the name search has no preview");
  }
  if (!binding && (args.prepare !== undefined || BOUND_EDIT_KEYS.some(key => args[key] !== undefined))) {
    throw new BoundRefusal("preview_requires_bound", "--prepare and an exact edit need the --bound-* arguments; the name search has neither");
  }
  // OrangePro's own commands set this: they change a function only at its exact position, so a call from
  // them without a binding is a defect, refused here rather than answered by a search by name.
  if (!binding && process.env.ORANGEPRO_PROOF_NO_NAME_SEARCH === "1") {
    throw new BoundRefusal("name_search_disabled", "this call came from OrangePro without an exact position; OrangePro never changes a function found by searching for its name");
  }
  const output = binding ? runBound(args, binding) : runProof(args, nameSearchRoot(path.resolve(args.root)), null);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else if (output.status === "preview" || output.status === "prepared") {
    process.stdout.write(output.diff);
  } else {
    process.stdout.write(`${output.status}: ${output.reason}\n`);
    process.stdout.write(`baseline=${output.baseline.exitCode} mutant=${output.mutant.exitCode} median_ms=${output.medianProofMs}\n`);
  }
  process.exitCode = output.status === "unrunnable" ? 2 : 0;
}

try {
  main();
} catch (error) {
  if (error instanceof BoundRefusal) {
    // A named refusal is a result, not a crash: JSON on stdout when asked for, exit code 2.
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ status: "refused", proven: false, refusal: error.code, reason: error.message }, null, 2)}\n`);
    } else {
      process.stderr.write(`${error.message}\n`);
    }
    process.exitCode = 2;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(error instanceof UsageError ? `${message}\n\n${usage()}\n` : `${message}\n`);
    process.exitCode = 1;
  }
}
