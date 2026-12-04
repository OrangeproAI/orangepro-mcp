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

function runSpike(fixture: string, args: { test?: string; target?: string; func?: string; mode?: "sentinel" | "equivalent"; preflight?: boolean; pythonRunner?: string; skipPreflight?: boolean; timeoutMs?: number }) {
  const command = [spike, "--root", fixture, "--test", args.test ?? "tests/test_app.py::test_adds_two_numbers"];
  if (args.preflight) command.push("--preflight");
  else command.push("--target", args.target ?? "app.py", "--func", args.func ?? "add", "--mode", args.mode ?? "sentinel");
  if (args.pythonRunner) command.push("--python-runner", args.pythonRunner);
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

  it("fails closed for an unannotated function without a direct type-constraining oracle", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def answer():\n    return 42\n",
      "tests/test_app.py": "from app import answer\n\ndef test_answer():\n    assert answer() > 0\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_answer", target: "app.py", func: "answer" });
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.category).toBe("mutation_unsupported");
      expect(verdict.reason).toContain("return_annotation_or_observed_oracle_required");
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

  it("still refuses an unannotated function that returns a value on any path", () => {
    const fixture = tempPythonProject({
      "pyproject.toml": UV_PROJECT,
      "app.py": "def pick(flag):\n    if flag:\n        return 'yes'\n    print('no')\n",
      "tests/test_app.py": "from app import pick\n\ndef test_pick():\n    assert pick(True)\n"
    });
    try {
      const verdict = runSpike(fixture, { test: "tests/test_app.py::test_pick", target: "app.py", func: "pick" });
      expect(verdict.status).toBe("unrunnable");
      expect(verdict.reason).toContain("return_annotation_or_observed_oracle_required");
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
