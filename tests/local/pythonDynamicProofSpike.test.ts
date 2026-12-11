import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const spike = path.join(root, "scripts/spikes/python-dynamic-proof-spike.mjs");
const fixtures = path.join(root, "tests/local/__fixtures__/python-proof");
const TEST_TIMEOUT = 60_000;

const HAS_UV = spawnSync("uv", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status === 0;
const HAS_PYTHON = spawnSync("python", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status === 0;
const PYTHON = spawnSync("python3", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status === 0 ? "python3" : "python";
const FALLBACK_PYTHON = HAS_PYTHON ? "python" : "python3";
const UV_PROJECT = "[project]\nname='r7-proof'\nversion='0.0.1'\nrequires-python='>=3.12'\ndependencies=['pytest']\n[tool.uv]\n";

function runSpike(fixture: string, args: { className?: string; test?: string; target?: string; func?: string; mode?: "sentinel" | "equivalent"; preflight?: boolean; pythonRunner?: string; skipPreflight?: boolean; timeoutMs?: number }) {
  const command = [spike, "--root", fixture, "--test", args.test ?? "tests/test_app.py::test_adds_two_numbers"];
  if (args.preflight) command.push("--preflight");
  else command.push("--target", args.target ?? "app.py", "--func", args.func ?? "add", "--mode", args.mode ?? "sentinel");
  if (args.pythonRunner) command.push("--python-runner", args.pythonRunner);
  if (args.className) command.push("--class-name", args.className);
  if (args.skipPreflight) command.push("--skip-preflight");
  if (args.timeoutMs) command.push("--timeout-ms", String(args.timeoutMs));
  command.push("--json");
  const result = spawnSync(process.execPath, command, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: TEST_TIMEOUT });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  return JSON.parse(result.stdout);
}

function tempPythonProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "python-proof-r7-"));
  for (const [rel, body] of Object.entries(files)) {
    const absolute = path.join(dir, rel);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, body, "utf8");
  }
  return dir;
}

// CI sets ORANGEPRO_REQUIRE_UV=1 so a missing uv fails the job instead of silently
// skipping every proof case below (a green run must mean these cases executed).
const REQUIRE_UV = process.env.ORANGEPRO_REQUIRE_UV === "1";

describe("python proof environment", () => {
  it.runIf(REQUIRE_UV)("has uv, so the proof cases run instead of being skipped", () => {
    expect(HAS_UV, "ORANGEPRO_REQUIRE_UV=1 but uv was not found on PATH").toBe(true);
  });
});

describe.skipIf(!HAS_UV)("python dynamic proof spike (R7.1)", () => {
  it("copies a symlinked source root, and no link inside it, never writing the mutant through either (context 13.2-21)", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    const holder = mkdtempSync(path.join(tmpdir(), "python-proof-link-"));
    const outside = mkdtempSync(path.join(tmpdir(), "python-proof-outside-"));
    writeFileSync(path.join(outside, "keep.py"), "VALUE = 1\n");
    symlinkSync(outside, path.join(fixture, "vendor"), "dir");
    const linked = path.join(holder, "linked");
    symlinkSync(fixture, linked, "dir");
    const before = readFileSync(path.join(fixture, "app.py"));
    try {
      const verdict = runSpike(linked, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.status, JSON.stringify(verdict)).toBe("proven");
      expect(readFileSync(path.join(fixture, "app.py"))).toEqual(before);
      expect(readFileSync(path.join(outside, "keep.py"), "utf8")).toBe("VALUE = 1\n");
    } finally {
      for (const dir of [fixture, holder, outside]) rmSync(dir, { recursive: true, force: true });
    }
  }, TEST_TIMEOUT);

  // F4: a test that passes on the mutated copy "misses a break" only when it ran the function.
  it("tells ran-but-missed from never-ran, and never calls an unreached function a survivor", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer() -> int:\n    return 42\n\ndef other() -> int:\n    return 7\n\ndef inline() -> int: return 9\n",
      "tests/test_app.py": [
        "from unittest import mock",
        "import os",
        "from app import answer, inline, other",
        "",
        "def test_weak():",
        "    answer()",
        "    assert True",
        "",
        "def test_weak_inline():",
        "    inline()",
        "    assert True",
        "",
        "def test_other():",
        "    assert other() == 7",
        ""
      ].join("\n"),
      "tests/test_hides.py": [
        "from unittest import mock",
        "import os",
        "from app import answer",
        "",
        "def test_cleared_environment():",
        "    with mock.patch.dict(os.environ, {}, clear=True):",
        "        answer()",
        "    assert True",
        ""
      ].join("\n")
    });
    try {
      const weak = runSpike(fixture, { test: "tests/test_app.py::test_weak", target: "app.py", func: "answer" });
      expect(weak).toMatchObject({ status: "associated_survived", reach: "ran", proven: false });
      const weakInline = runSpike(fixture, { test: "tests/test_app.py::test_weak_inline", target: "app.py", func: "inline" });
      expect(weakInline).toMatchObject({ status: "associated_survived", reach: "ran", proven: false });
      const never = runSpike(fixture, { test: "tests/test_app.py::test_other", target: "app.py", func: "answer" });
      expect(never).toMatchObject({ status: "not_exercised", reach: "never_ran", proven: false, reason: "not exercised: this test never runs answer" });
      // A test that empties the environment hides the marker: an empty file then proves nothing.
      const hidden = runSpike(fixture, { test: "tests/test_hides.py::test_cleared_environment", target: "app.py", func: "answer" });
      expect(hidden).toMatchObject({ status: "reach_unknown", reach: "unknown", proven: false });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT * 4);

  it("proves a typed scalar function and discloses identical runner diagnostics", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.status).toBe("proven");
      expect(verdict.mutation).toEqual({ sentinel: "0", source: "annotation:scalar" });
      expect(verdict.diagnostics).toEqual(expect.objectContaining({ command: expect.stringContaining("uv run --no-sync python -m pytest"), cwd: fixture, exit_code: 1, duration_ms: expect.any(Number), failure_class: "test_failed", stdout_tail: expect.any(Array), stderr_tail: expect.any(Array) }));
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("uses uv frozen when uv.lock is present and keeps the run command structured", () => {
    const fixture = tempPythonProject({
      "uv.lock": "version = 1\nrevision = 1\nrequires-python = '>=3.12'\n",
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      // A synthetic hand-written lock can be stale; selection must nevertheless be
      // visible and any execution failure must fail closed rather than fall back.
      expect(verdict.diagnostics.command).toContain("uv sync --frozen --no-install-workspace");
      expect(verdict.status).not.toBe("proven");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("prepares dependencies without building a local workspace package, then proves the copied source", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT + "\n[build-system]\nrequires=['setuptools']\nbuild-backend='missing_backend_that_must_not_run'\n",
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.status, JSON.stringify(verdict)).toBe("proven");
      expect(verdict.diagnostics.command).toContain("uv run --no-sync python -m pytest");
      expect(existsSync(path.join(fixture, ".venv"))).toBe(false);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("reuses a prepared uv environment without syncing or building the local project", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT + "\n[build-system]\nrequires=['setuptools']\nbuild-backend='missing_backend_that_must_not_run'\n",
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const sync = spawnSync("uv", ["sync", "--no-install-workspace"], { cwd: fixture, encoding: "utf8", timeout: TEST_TIMEOUT });
      expect(sync.status, sync.stderr).toBe(0);
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.status, JSON.stringify(verdict)).toBe("proven");
      expect(verdict.diagnostics.command).toContain(path.join(fixture, ".venv/bin/python") + " -m pytest");
      expect(existsSync(path.join(fixture, ".venv", "bin", "python"))).toBe(true);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("imports the sandbox copy despite an editable installation pointing at the original", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": "[project]\nname='editable-proof-fixture'\nversion='0.0.1'\n[build-system]\nrequires=['setuptools']\nbuild-backend='setuptools.build_meta'\n",
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const venv = spawnSync("uv", ["venv", ".venv", "--python", PYTHON], { cwd: fixture, encoding: "utf8", timeout: TEST_TIMEOUT });
      expect(venv.status, venv.stderr).toBe(0);
      const install = spawnSync("uv", ["pip", "install", "--python", path.join(fixture, ".venv/bin/python"), "-e", fixture, "pytest"], { cwd: fixture, encoding: "utf8", timeout: TEST_TIMEOUT });
      expect(install.status, install.stderr).toBe(0);
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.status, JSON.stringify(verdict)).toBe("proven");
      expect(verdict.target_import).toMatchObject({ verified: true, module: "app" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("gives an unannotated function that returns a value the placeholder; an ordering comparison on it is an error, never a catch", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer():\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() > 0\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      // `placeholder > 0` raises TypeError: the test stopped before any assertion mismatch.
      expect(verdict.proven).toBe(false);
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.reason).toBe("pytest failure raised before a trusted assertion mismatch");
      expect(verdict.mutation).toEqual({ sentinel: "_OrangeProReplacedValue()", source: "placeholder:any_return_type" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("proves an unannotated function that never returns a value by removing its side effect", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "store.py": [
        "class Store:",
        "    def __init__(self, client):",
        "        self.client = client",
        "",
        "    def remove(self, key):",
        "        def prefixed(k):",
        "            return 'ns:' + k",
        "        self.client.delete(prefixed(key))",
        ""
      ].join("\n"),
      "tests/test_store.py": [
        "from unittest.mock import MagicMock",
        "from store import Store",
        "",
        "def test_remove_deletes_prefixed_key():",
        "    client = MagicMock()",
        "    Store(client).remove('a')",
        "    client.delete.assert_called_once_with('ns:a')",
        ""
      ].join("\n")
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_store.py::test_remove_deletes_prefixed_key", target: "store.py", func: "remove" });
      expect(verdict.status).toBe("proven");
      expect(verdict.mutation).toEqual({ sentinel: "None", source: "body:no_return_value" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("proves a kill even when the code under test logs ERROR lines that pytest prints as captured output", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "store.py": [
        "import logging",
        "log = logging.getLogger('store')",
        "",
        "class Store:",
        "    def __init__(self, client):",
        "        log.error('Error connecting to backing store')",
        "        print('ERROR something printed by the app')",
        "        self.client = client",
        "",
        "    def remove(self, key):",
        "        self.client.delete(key)",
        ""
      ].join("\n"),
      "tests/test_store.py": [
        "from unittest.mock import MagicMock",
        "from store import Store",
        "",
        "def test_remove_deletes_key():",
        "    client = MagicMock()",
        "    Store(client).remove('a')",
        "    client.delete.assert_called_once_with('a')",
        ""
      ].join("\n")
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_store.py::test_remove_deletes_key", target: "store.py", func: "remove" });
      expect(verdict.status).toBe("proven");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("proves an unannotated function that returns a value on some path when the test checks the result", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def pick(flag):\n    if flag:\n        return 'yes'\n    print('no')\n",
      "tests/test_app.py": "from app import pick\n\ndef test_pick():\n    assert pick(True)\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_pick", target: "app.py", func: "pick" });
      // The placeholder is false in a condition, so `assert pick(True)` fails at the assertion.
      expect(verdict.status).toBe("proven");
      expect(verdict.mutation).toEqual({ sentinel: "_OrangeProReplacedValue()", source: "placeholder:any_return_type" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("permits an unannotated function only when a direct scalar equality oracle constrains it", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer():\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.status).toBe("proven");
      expect(verdict.mutation).toEqual({ sentinel: "0", source: "observed_oracle:scalar" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("classifies collection/import failure as environment_unavailable in one collection preflight", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "import definitely_missing_r7_dependency\n\ndef test_answer():\n    assert True\n"
    });
    try {
      const verdict = runSpike(fixture, { preflight: true });
      expect(verdict.status).toBe("environment_unavailable");
      expect(verdict.category).toBe("collection_error");
      expect(verdict.diagnostics).toMatchObject({ failure_class: "collection_error", stdout_tail: expect.any(Array), stderr_tail: expect.any(Array) });
      expect(verdict.diagnostics.stdout_tail.length).toBeLessThanOrEqual(40);
      expect(verdict.diagnostics.stderr_tail.length).toBeLessThanOrEqual(40);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("uses the nested test project cwd while allowing a target elsewhere inside the repo", () => {
    const fixture = tempPythonProject({
      "shared.py": "def answer() -> int:\n    return 42\n",
      "apps/api/pyproject.toml": UV_PROJECT,
      "apps/api/tests/test_app.py": "import sys\nfrom pathlib import Path\nsys.path.insert(0, str(Path(__file__).parents[3]))\nfrom shared import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "apps/api/tests/test_app.py::test_answer", target: "shared.py", func: "answer" });
      expect(verdict.status).toBe("proven");
      expect(verdict.project_root).toBe("apps/api");
      expect(verdict.diagnostics.cwd).toBe(path.join(fixture, "apps/api"));
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("proves a target inside a namespace subpackage (no __init__.py) of a regular package", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "pkg/__init__.py": "",
      "pkg/experimental/server/db.py": "def answer() -> int:\n    return 42\n",
      "tests/test_db.py": "from pkg.experimental.server.db import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_db.py::test_answer", target: "pkg/experimental/server/db.py", func: "answer" });
      expect(verdict.status).toBe("proven");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("still refuses a target whose top-level folder is not a regular package", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "loose/server/db.py": "def answer() -> int:\n    return 42\n",
      "tests/test_db.py": "from loose.server.db import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_db.py::test_answer", target: "loose/server/db.py", func: "answer" });
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.reason).toContain("target_not_loaded_from_sandbox");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  describe("a src/ folder that is itself a package gives each file two module names", () => {
    // src/core/calc.py is both `src.core.calc` and `core.calc`. The conftest puts src/
    // on sys.path, as agentex's does, so a test can use either name.
    const SRC_PACKAGE = {
      "pyproject.toml": UV_PROJECT,
      "conftest.py": "import sys\nfrom pathlib import Path\nsys.path.insert(0, str(Path(__file__).parent / 'src'))\n",
      "src/__init__.py": "",
      "src/core/__init__.py": "",
      "src/core/calc.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
      "src/api.py": "from src.core.calc import add\n\ndef total(values):\n    out = 0\n    for v in values:\n        out = add(out, v)\n    return out\n"
    };
    const run = (files: Record<string, string>, mode: "sentinel" | "equivalent" = "sentinel") => {
      const fixture = tempPythonProject({ ...SRC_PACKAGE, ...files });
      try { return runSpike(fixture, { test: "tests/test_calc.py::test_add", target: "src/core/calc.py", func: "add", mode }); }
      finally { rmSync(fixture, { recursive: true, force: true }); }
    };

    it("proves with the name the test imports, and the import check confirms it", () => {
      const verdict = run({ "tests/test_calc.py": "from src.core.calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n" });
      expect(verdict.status).toBe("proven");
      expect(verdict.target_import).toEqual({ verified: true, module: "src.core.calc" });
    }, TEST_TIMEOUT);

    it("never proves a change-nothing mutant under the chosen name", () => {
      const verdict = run({ "tests/test_calc.py": "from src.core.calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n" }, "equivalent");
      expect(verdict.proven).toBe(false);
      expect(verdict.status).not.toBe("proven");
    }, TEST_TIMEOUT);

    it("reached through another module, uses the test's top-level package", () => {
      const verdict = run({ "tests/test_calc.py": "from src.api import total\n\ndef test_add():\n    assert total([2, 3]) == 5\n" });
      expect(verdict.status).toBe("proven");
      expect(verdict.target_import.module).toBe("src.core.calc");
    }, TEST_TIMEOUT);

    it("refuses when the test imports both names", () => {
      const verdict = run({ "tests/test_calc.py": "from src.core.calc import add\nfrom core.calc import add as add2\n\ndef test_add():\n    assert add(2, 3) == add2(2, 3) == 5\n" });
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.reason).toContain("ambiguous or unsupported Python module path");
    }, TEST_TIMEOUT);

    it("refuses when the test imports neither name", () => {
      const verdict = run({ "tests/test_calc.py": "import importlib\n\ndef test_add():\n    assert importlib.import_module('src.core.calc').add(2, 3) == 5\n" });
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.reason).toContain("ambiguous or unsupported Python module path");
    }, TEST_TIMEOUT);

    it("refuses when the chosen name loads a different copy of the code", () => {
      // A top-level core/ package shadows src/core/: `core.calc` is chosen, but it
      // loads ./core/calc.py, not the file being changed. The import check refuses.
      const verdict = run({
        "core/__init__.py": "",
        "core/calc.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
        "tests/test_calc.py": "from core.calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n"
      });
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.reason).toContain("target import did not resolve to the copied source");
    }, TEST_TIMEOUT);
  });

  it("parses a custom runner into argv without a shell and redacts separate diagnostic tails", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "runner.py": [
        "import os, sys",
        "print('stdout-' + os.environ.get('PROOF_MARK', 'missing'))",
        "print('api_key=abcdefghijklmnopqrstuv', file=sys.stderr)",
        "raise SystemExit(2)"
      ].join("\n"),
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "def test_answer():\n    assert True\n"
    });
    try {
      const verdict = runSpike(fixture, { preflight: true, pythonRunner: `${PYTHON} runner.py --label 'two words'; touch shell-was-run` });
      expect(verdict.diagnostics.command).toContain(`${PYTHON} runner.py --label two words; touch shell-was-run -q --collect-only`);
      expect(verdict.diagnostics.failure_class).toBe("env_unavailable");
      expect(verdict.diagnostics.stdout_tail.join("\n")).toContain("stdout-missing");
      expect(verdict.diagnostics.stderr_tail.join("\n")).toContain("<redacted:credential>");
      expect(verdict.diagnostics.stderr_tail.join("\n")).not.toContain("abcdefghijklmnopqrstuv");
      expect(existsSync(path.join(fixture, "shell-was-run"))).toBe(false);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("classifies a missing custom executable and a timeout as env-unavailable and timeout diagnostics", () => {
    const missing = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "def test_answer():\n    assert True\n"
    });
    const slow = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "runner.py": "import time\ntime.sleep(10)\n",
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "def test_answer():\n    assert True\n"
    });
    try {
      const missingVerdict = runSpike(missing, { preflight: true, pythonRunner: "definitely-missing-python-proof-runner" });
      expect(missingVerdict).toMatchObject({ status: "environment_unavailable", category: "environment_unavailable" });
      expect(missingVerdict.diagnostics).toMatchObject({ failure_class: "env_unavailable", exit_code: null });

      const timeoutVerdict = runSpike(slow, { preflight: true, pythonRunner: `${PYTHON} runner.py`, timeoutMs: 50 });
      expect(timeoutVerdict).toMatchObject({ status: "environment_unavailable", category: "environment_unavailable" });
      expect(timeoutVerdict.diagnostics).toMatchObject({ failure_class: "timeout" });
    } finally {
      rmSync(missing, { recursive: true, force: true });
      rmSync(slow, { recursive: true, force: true });
    }
  }, TEST_TIMEOUT);

  it("does not copy Cargo build output into the isolated Python project", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "native/Cargo.toml": "[package]\nname='native-fixture'\nversion='0.1.0'\n",
      "native/target/debug/deps/generated.o": "compiled artifact, not source",
      "runner.py": "from pathlib import Path\nprint('COPIED_TARGET=' + str(Path('native/target').exists()))\nraise SystemExit(2)\n",
      "tests/test_app.py": "def test_answer():\n    assert True\n"
    });
    try {
      const verdict = runSpike(fixture, { preflight: true, pythonRunner: `${PYTHON} runner.py` });
      expect(verdict.diagnostics.stdout_tail.join("\n")).toContain("COPIED_TARGET=False");
      expect(existsSync(path.join(fixture, "native/target/debug/deps/generated.o"))).toBe(true);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("kills timed-out runner descendants before cleaning the isolated copy", async () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "runner.py": [
        "import subprocess, sys, time",
        "subprocess.Popen([sys.executable, '-c', 'import time; from pathlib import Path; time.sleep(0.3); Path(' + repr(sys.argv[1]) + ').write_text(\"survived\")'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
        "time.sleep(5)"
      ].join("\n"),
      "tests/test_app.py": "def test_answer():\n    assert True\n"
    });
    const marker = path.join(fixture, "surviving-child.txt");
    try {
      const verdict = runSpike(fixture, { preflight: true, pythonRunner: `${PYTHON} runner.py '${marker}'`, timeoutMs: 100 });
      expect(verdict.diagnostics.failure_class).toBe("timeout");
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(existsSync(marker)).toBe(false);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("uses python3 as the fallback interpreter when python is unavailable", () => {
    const fixture = tempPythonProject({
      "app.py": "def answer() -> int:\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() == 42\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.diagnostics.command).toContain(`${FALLBACK_PYTHON} -m pytest`);
      if (!HAS_PYTHON) expect(verdict.diagnostics.runner_fallback).toContain("python is unavailable; using python3");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("supports skipping a previously successful preflight and uses a mapping sentinel", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "from typing import Mapping\n\ndef value() -> Mapping[str, int]:\n    return {'answer': 42}\n",
      "tests/test_app.py": "from app import value\n\ndef test_value():\n    assert value() == {'answer': 42}\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_value", target: "app.py", func: "value", skipPreflight: true });
      expect(verdict.status).toBe("proven");
      expect(verdict.mutation).toEqual({ sentinel: "{}", source: "annotation:mapping" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("uses the same empty mapping sentinel and provenance for a concrete dict annotation", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def value() -> dict[str, int]:\n    return {'answer': 42}\n",
      "tests/test_app.py": "from app import value\n\ndef test_value():\n    assert value() == {'answer': 42}\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_value", target: "app.py", func: "value", skipPreflight: true });
      expect(verdict.status).toBe("proven");
      expect(verdict.mutation).toEqual({ sentinel: "{}", source: "annotation:mapping" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);
});

// A fault for any return type (pre-registration PY, 5 Dec 2026): a placeholder where no ready-made value
// fits, the function picked by its class when a name occurs twice, and pytest's own "DID NOT RAISE".
const MUTATE = path.join(root, "scripts/spikes/python-mutate.py");
const PLACEHOLDER = { sentinel: "_OrangeProReplacedValue()", source: "placeholder:any_return_type" };
const MODEL_APP = [
  "from dataclasses import dataclass",
  "",
  "@dataclass",
  "class Order:",
  "    total: int",
  "",
  "async def unused() -> Order:",
  "    return Order(0)",
  "",
  "def make(total: int) -> Order:",
  "    if total < 0:",
  "        raise ValueError('negative total')",
  "    return Order(total)",
  ""
].join("\n");

describe.skipIf(!HAS_UV)("python proof: a fault for any return type", () => {
  const project = (tests: string): string => tempPythonProject({ "pyproject.toml": UV_PROJECT, "app.py": MODEL_APP, "tests/test_app.py": tests });
  const prove = (fixture: string, test: string) => runSpike(fixture, { test: `tests/test_app.py::${test}`, target: "app.py", func: "make" });

  it("returns a placeholder for a class return type, and a test that compares a field fails at its own assert", () => {
    const fixture = project("from app import make\n\ndef test_total():\n    assert make(5).total == 5\n");
    try {
      const verdict = prove(fixture, "test_total");
      expect(verdict.status).toBe("proven");
      expect(verdict.reason).toBe("mutant failed at a trusted pytest assertion");
      expect(verdict.mutation).toEqual(PLACEHOLDER);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("is never Proven by a test that does not compare the result: it survives, and the run is seen", () => {
    const fixture = project("from app import make\n\ndef test_weak():\n    result = make(5)\n    assert result is not None\n    result.total\n");
    try {
      const verdict = prove(fixture, "test_weak");
      expect(verdict.proven).toBe(false);
      expect(verdict.status).toBe("associated_survived");
      expect(verdict.reach).toBe("ran");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("is not Proven by a test that compares the output only with another call of the same function", () => {
    // Both sides are the placeholder. Two placeholders are equal, as two results of any consistently wrong
    // function would be, so the test passes on the fault: it survives, and is not counted as a catch.
    const fixture = project("from app import make\n\ndef test_same_call():\n    assert make(5) == make(5)\n    assert make(5).total == make(5).total\n");
    try {
      const verdict = prove(fixture, "test_same_call");
      expect(verdict.proven).toBe(false);
      expect(verdict.status).toBe("associated_survived");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("never proves a change-nothing mutant of a class-typed function", () => {
    const fixture = project("from app import make\n\ndef test_total():\n    assert make(5).total == 5\n");
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_total", target: "app.py", func: "make", mode: "equivalent" });
      expect(verdict.proven).toBe(false);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("counts pytest's DID NOT RAISE in the selected test as that test's assertion failing", () => {
    const fixture = project("import pytest\nfrom app import make\n\ndef test_refuses_negative():\n    with pytest.raises(ValueError):\n        make(-1)\n");
    try {
      const verdict = prove(fixture, "test_refuses_negative");
      expect(verdict.status).toBe("proven");
      expect(verdict.mutant.assertionFailure).toBe(true);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("does not count any other pytest Failed (pytest.fail) as an assertion", () => {
    const fixture = project("import pytest\nfrom app import make\n\ndef test_fail_call():\n    if not make(5):\n        pytest.fail('no order')\n");
    try {
      const verdict = prove(fixture, "test_fail_call");
      expect(verdict.proven).toBe(false);
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.reason).toBe("pytest failure raised before a trusted assertion mismatch");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  // Proof rule v7: an exception other than the expected one, raised inside the test's own pytest.raises block.
  it("counts a different exception raised inside the test's pytest.raises block, and names the kind", () => {
    const fixture = project("import pytest\nfrom app import make\n\ndef test_refuses_negative():\n    with pytest.raises(ValueError):\n        make(-1) < make(-2)\n");
    try {
      const verdict = prove(fixture, "test_refuses_negative");
      expect(verdict.status).toBe("proven");
      expect(verdict.mutant).toMatchObject({ assertionFailure: true, catchKind: "raised_other_exception", expected: "ValueError", raised: "TypeError" });
      expect(verdict.reason).toBe("mutant failed inside the test's pytest.raises block: expected ValueError, a different exception was raised: TypeError");
      // The change-nothing control proves nothing.
      const control = runSpike(fixture, { test: "tests/test_app.py::test_refuses_negative", target: "app.py", func: "make", mode: "equivalent" });
      expect(control.proven).toBe(false);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("names the two older kinds of catch as well", () => {
    const fixture = project("import pytest\nfrom app import make\n\ndef test_total():\n    assert make(5).total == 5\n\ndef test_refuses_negative():\n    with pytest.raises(ValueError):\n        make(-1)\n");
    try {
      expect(prove(fixture, "test_total").mutant.catchKind).toBe("assertion");
      expect(prove(fixture, "test_refuses_negative").mutant.catchKind).toBe("did_not_raise");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("reads a test whose signature runs over several lines, in a class, with parameters", () => {
    const tests = "import pytest\nfrom app import make\n\nclass TestMake:\n    @pytest.mark.parametrize(\n        \"total\",\n        [\n            pytest.param(-1, id=\"minus-one\"),\n            pytest.param(-2, id=\"minus-two\"),\n        ],\n    )\n    def test_refuses_negative(\n        self, total\n    ):\n        limit = 0\n        with pytest.raises(ValueError) as exc:\n            make(total) < make(\n                limit\n            )\n        assert exc.value\n";
    const fixture = project(tests);
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::TestMake::test_refuses_negative", target: "app.py", func: "make" });
      expect(verdict.status).toBe("proven");
      expect(verdict.mutant).toMatchObject({ catchKind: "raised_other_exception", expected: "ValueError", raised: "TypeError" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("reads a chained exception by its last link: the exception that left the block", () => {
    const tests = "import pytest\nfrom app import make\n\ndef test_chain():\n    with pytest.raises(ValueError):\n        try:\n            raise KeyError('inner')\n        except KeyError:\n            make(-1) < make(-2)\n";
    const fixture = project(tests);
    try {
      const verdict = prove(fixture, "test_chain");
      expect(verdict.status).toBe("proven");
      expect(verdict.mutant).toMatchObject({ catchKind: "raised_other_exception", expected: "ValueError", raised: "TypeError" });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("does not count a chained exception whose last link was raised outside the block", () => {
    const tests = "import pytest\nfrom app import make\n\ndef test_chain_outside():\n    try:\n        with pytest.raises(ValueError):\n            make(-1) < make(-2)\n    except TypeError:\n        raise RuntimeError('wrapped')\n";
    const fixture = project(tests);
    try {
      const verdict = prove(fixture, "test_chain_outside");
      expect(verdict.proven).toBe(false);
      expect(verdict.status).toBe("unrunnable");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("does not count a raises block that belongs to another function than the selected test", () => {
    const tests = "import pytest\nfrom app import make\n\ndef check():\n    with pytest.raises(ValueError):\n        make(-1) < make(-2)\n\ndef test_uses_helper():\n    check()\n";
    const fixture = project(tests);
    try {
      const verdict = prove(fixture, "test_uses_helper");
      expect(verdict.proven).toBe(false);
      expect(verdict.status).toBe("unrunnable");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("counts the call form pytest.raises(X, callable) the same way", () => {
    const fixture = project("import pytest\nfrom app import make\n\ndef test_call_form():\n    pytest.raises(ValueError, lambda: make(-1) < make(-2))\n");
    try {
      const verdict = prove(fixture, "test_call_form");
      expect(verdict.status).toBe("proven");
      expect(verdict.mutant.catchKind).toBe("raised_other_exception");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("does not count an exception raised before the block, after it, or inside a raises that is not pytest's", () => {
    const before = "import pytest\nfrom app import make\n\ndef test_before():\n    sorted([make(3), make(4)], key=lambda o: o.total)\n    with pytest.raises(ValueError):\n        make(-1)\n";
    const after = "import pytest\nfrom app import make\n\ndef test_after():\n    with pytest.raises(ZeroDivisionError):\n        1 / 0\n    # the block has ended\n    sorted([make(3), make(4)], key=lambda o: o.total)\n";
    const own = "from contextlib import contextmanager\nfrom app import make\n\n@contextmanager\ndef raises(kind):\n    try:\n        yield\n    except kind:\n        return\n    raise RuntimeError('nothing raised')\n\ndef test_own_raises():\n    with raises(ValueError):\n        make(-1) < make(-2)\n";
    for (const [tests, name] of [[before, "test_before"], [after, "test_after"], [own, "test_own_raises"]] as const) {
      const fixture = project(tests);
      try {
        const verdict = prove(fixture, name);
        expect(verdict.proven, name).toBe(false);
        expect(verdict.status, name).toBe("unrunnable");
        expect(verdict.reason, name).toBe("pytest failure raised before a trusted assertion mismatch");
      } finally { rmSync(fixture, { recursive: true, force: true }); }
    }
  }, TEST_TIMEOUT * 3);

  it("does not count pytest.fail inside the block", () => {
    const fixture = project("import pytest\nfrom app import make\n\ndef test_fail_inside():\n    with pytest.raises(ValueError):\n        if not make(5):\n            pytest.fail('no order')\n        make(-1)\n");
    try {
      const verdict = prove(fixture, "test_fail_inside");
      expect(verdict.proven).toBe(false);
      expect(verdict.status).toBe("unrunnable");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);

  it("picks the function inside the symbol's class when the name occurs twice, and stays refused without the class", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "class Resource:\n    def agent(self) -> int:\n        return 1\n\nclass Selector:\n    def agent(self) -> int:\n        return 2\n",
      "tests/test_app.py": "from app import Resource, Selector\n\ndef test_resource():\n    assert Resource().agent() == 1\n\ndef test_selector():\n    assert Selector().agent() == 2\n"
    });
    try {
      const bare = runSpike(fixture, { test: "tests/test_app.py::test_resource", target: "app.py", func: "agent" });
      expect(bare.status).toBe("unrunnable");
      expect(bare.reason).toContain("ambiguous_function");
      const picked = runSpike(fixture, { test: "tests/test_app.py::test_resource", target: "app.py", func: "agent", className: "Resource" });
      expect(picked.status).toBe("proven");
      // The other class's function is untouched: its own test passes on the same mutant.
      const other = runSpike(fixture, { test: "tests/test_app.py::test_selector", target: "app.py", func: "agent", className: "Resource" });
      expect(other.proven).toBe(false);
      expect(other.status).toBe("not_exercised");
      const missing = runSpike(fixture, { test: "tests/test_app.py::test_resource", target: "app.py", func: "agent", className: "Nothing" });
      expect(missing.reason).toContain("function_not_found");
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, TEST_TIMEOUT);
});

describe("python mutation helper: the placeholder and the ready-made values", () => {
  const mutated = (source: string, func: string): { result: { ok: boolean; sentinel?: string; sentinel_source?: string; reason?: string }; text: string; dir: string } => {
    const dir = mkdtempSync(path.join(tmpdir(), "python-mutate-"));
    const file = path.join(dir, "mod.py");
    writeFileSync(file, source);
    const run = spawnSync(PYTHON, [MUTATE, "--file", file, "--func", func], { encoding: "utf8" });
    return { result: JSON.parse(run.stdout), text: readFileSync(file, "utf8"), dir };
  };

  it("keeps a ready-made value's mutated code exactly as it was", () => {
    const { result, text, dir } = mutated("def count(items) -> int:\n    return len(items)\n", "count");
    try {
      expect(result).toMatchObject({ ok: true, sentinel: "0", sentinel_source: "annotation:scalar" });
      expect(text).toBe([
        "def count(items) -> int:",
        "    try:",
        '        __import__("io").open(__import__("os").environ["ORANGEPRO_REACH_FILE"], "a").write("ran\\n")',
        "    except BaseException:",
        "        pass",
        "    return 0",
        ""
      ].join("\n"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("still refuses a generator", () => {
    const { result, dir } = mutated("class Row: ...\n\ndef rows() -> Row:\n    yield Row()\n", "rows");
    try {
      expect(result).toEqual({ ok: false, reason: "unsupported_generator" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("the placeholder never hangs or recurses, has fixed truth, length, hash and text, and is not awaitable", () => {
    const { result, dir } = mutated("class Row: ...\n\ndef row() -> Row:\n    return Row()\n\nasync def later() -> Row:\n    return Row()\n", "row");
    try {
      expect(result).toMatchObject({ ok: true, sentinel: "_OrangeProReplacedValue()", sentinel_source: "placeholder:any_return_type" });
      const check = [
        "import copy, inspect, json, sys",
        "sys.setrecursionlimit(200)",
        "from mod import row",
        "value = row()",
        "deep = value",
        "for _ in range(50):",
        "    deep = deep.anything[0]('x', key=1)",
        "facts = {",
        "    'list': list(value), 'len': len(value), 'bool': bool(value), 'hash': hash(value) == hash(row()),",
        "    'repr': repr(value), 'eq_self': value == value, 'eq_other_call': value == row(), 'ne_other_call': value != row(),",
        "    'eq_real': value == 1 or value == 'x' or value == None or value == object(), 'ne': value != 1, 'in_set': len({value, deep}),",
        "    'copy': repr(copy.copy(value)), 'json': json.dumps({'v': value}, default=str),",
        "    'awaitable': inspect.isawaitable(value), 'deep_is_placeholder': type(deep).__name__,",
        "}",
        "try:",
        "    value.__wrapped__",
        "    facts['dunder'] = 'answered'",
        "except AttributeError:",
        "    facts['dunder'] = 'AttributeError'",
        "print(json.dumps(facts))",
        ""
      ].join("\n");
      writeFileSync(path.join(dir, "check.py"), check);
      const run = spawnSync(PYTHON, ["check.py"], { cwd: dir, encoding: "utf8", timeout: 20_000 });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({
        list: [], len: 0, bool: false, hash: true, repr: "<value replaced by OrangePro>", eq_self: true, eq_other_call: true, ne_other_call: false,
        eq_real: false, ne: true, in_set: 1,
        copy: "<value replaced by OrangePro>", json: '{"v": "<value replaced by OrangePro>"}', awaitable: false,
        deep_is_placeholder: "_OrangeProReplacedValue", dunder: "AttributeError"
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
