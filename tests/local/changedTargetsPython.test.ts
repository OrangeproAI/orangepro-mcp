import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { __resetTreeSitterForTests, preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";
import { opChangedTargets, verifyTargetRecord, type ChangedTargetsOk, type ChangedTargetsResult } from "../../src/local/changedTargets.js";
import { describePythonTarget, parsePythonSource } from "../../src/local/changedTargetsPython.js";
import { sha256Hex } from "../../src/local/contracts/targetRecord.js";
import { opAnalyze, opInit } from "../../src/local/operations.js";

// Every case builds a real git repository with invented Python code, commits a
// base and a merged tree, analyses the merged commit and maps the change.

const NO_USER_CONFIG = "/definitely/not/here.json";
const DEPS = { clock: () => "2026-06-07T00:00:00Z", env: { ORANGEPRO_USER_CONFIG: NO_USER_CONFIG } as NodeJS.ProcessEnv };

const dirs: string[] = [];
beforeAll(async () => {
  vi.stubEnv("ORANGEPRO_USER_CONFIG", NO_USER_CONFIG);
  await preloadTreeSitter(["python", "go"]);
});
afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "ignore"]
  })
    .toString()
    .trim();
}

type Tree = Record<string, string>;

function commit(root: string, tree: Tree, message: string): string {
  for (const [rel, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  git(root, "add", "-A", "--", ...Object.keys(tree));
  git(root, "commit", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

function repo(baseTree: Tree, mergedTree: Tree): { root: string; base: string; merged: string } {
  const root = mkdtempSync(join(tmpdir(), "opro-changed-targets-py-"));
  dirs.push(root);
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  const base = commit(root, baseTree, "base");
  const merged = commit(root, mergedTree, "merged");
  opInit(root, DEPS);
  opAnalyze(root, { source: root }, DEPS);
  return { root, base, merged };
}

function ok(result: ChangedTargetsResult): ChangedTargetsOk {
  if (result.status !== "ok") throw new Error(`refused: ${result.refused} — ${result.message} ${(result.paths ?? []).join(", ")}`);
  return result;
}

function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`fixture does not contain: ${from}`);
  return text.replace(from, to);
}

const PYPROJECT = `[project]\nname = "ledger-desk"\nversion = "1.0.0"\n`;

// A non-ASCII comment sits before the functions, so byte offsets and string offsets differ.
const BILLING_PY = `# Tarifs — café, appliqués à chaque facture.
import functools

RATE = 0.2


def audit(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper


def net_total(lines, discount=0):
    """Sum of the line prices after the discount."""
    total = sum(line["price"] * line["qty"] for line in lines)

    def clamp(value):
        return max(value, 0)

    return clamp(total - discount)


@audit
def tax_due(amount):
    """Tax owed on an amount."""
    # Nothing is owed on a refund.
    if amount <= 0:
        return 0
    return round(amount * RATE, 2)


class Invoice:
    """One invoice."""

    def __init__(self, lines, days=0):
        self.lines = lines
        self.days = days

    def total(self):
        net = net_total(self.lines)
        return net + tax_due(net)

    @property
    def overdue(self):
        return self.days > 30

    @overdue.setter
    def overdue(self, value):
        self.days = 31 if value else 0


label = lambda invoice: "INV-%s" % invoice.number
`;

const API_PY = `from app.billing import Invoice, tax_due


def create_invoice_handler(request):
    invoice = Invoice(request["lines"])
    return {"total": invoice.total(), "tax": tax_due(invoice.total())}
`;

const TEST_PY = `from app.billing import tax_due


def test_tax_due():
    assert tax_due(100) == 20.0
`;

const BASE: Tree = {
  "pyproject.toml": PYPROJECT,
  "app/__init__.py": "",
  "app/billing.py": BILLING_PY,
  "app/api.py": API_PY,
  "tests/test_billing.py": TEST_PY,
  "tool/main.go": "package main\n\nfunc Run() int {\n\treturn 1\n}\n"
};

function change(from: string, to: string, extra: Tree = {}): { root: string; base: string; merged: string; result: ChangedTargetsOk } {
  const at = repo(BASE, { "app/billing.py": swap(BILLING_PY, from, to), ...extra });
  return { ...at, result: ok(opChangedTargets(at.root, { base: at.base, merged: at.merged, limit: 100 })) };
}

const ids = (result: ChangedTargetsOk): string[] => result.targets.map((record) => record.identity.symbol_id).sort();
const listedIds = (result: ChangedTargetsOk): string[] => result.listed.map((fn) => fn.symbol_id).sort();
const TAX = "sym:app/billing.py#tax_due";
const NET = "sym:app/billing.py#net_total";
const TOTAL = "sym:app/billing.py#Invoice.total";
const HANDLER = "sym:app/api.py#create_invoice_handler";

describe("changed-targets on Python", () => {
  it("maps a changed line to its function and follows an uncounted helper to the functions that use it", () => {
    const { result } = change("round(amount * RATE, 2)", "round(amount * RATE, 3)");
    expect(result.files).toEqual([{ path: "app/billing.py", change: "M", status: "blocks", blocks: 1 }]);
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0]).toMatchObject({ status: "mapped", symbols: [TAX] });
    expect(result.complete).toBe(true);
    // tax_due is in the graph but not counted here; the change is followed to its counted callers.
    expect(result.listed.find((fn) => fn.symbol_id === TAX)).toMatchObject({ reason: "not_counted", followed: true, change: "text_changed" });
    expect(ids(result)).toEqual([HANDLER, TOTAL]);
    for (const record of result.targets) {
      expect(record.selection.reason).toBe("affected_through");
      expect(record.identity.via_helper?.symbol_id).toBe(TAX);
    }
  });

  it("binds a record to the exact bytes of the definition, decorators included", () => {
    const { root, result } = change("round(amount * RATE, 2)", "round(amount * RATE, 3)");
    const bytes = readFileSync(join(root, "app/billing.py"));
    const described = describePythonTarget(bytes, "tax_due");
    if (!described.ok) throw new Error(described.refused);
    const { function: fn, body, function_sha256, declared_name } = described.target;
    const text = bytes.subarray(fn.bytes.start, fn.bytes.end).toString("utf8");
    expect(text.startsWith("@audit\ndef tax_due(amount):")).toBe(true);
    expect(text.endsWith("return round(amount * RATE, 3)")).toBe(true);
    expect(function_sha256).toBe(sha256Hex(bytes.subarray(fn.bytes.start, fn.bytes.end)));
    expect(declared_name).toBe("tax_due");
    expect(fn.lines).toEqual({ start: 24, end: 30 });
    expect(bytes.subarray(body!.bytes.start, body!.bytes.end).toString("utf8").startsWith('"""Tax owed')).toBe(true);
    // The non-ASCII comment above makes byte offsets larger than string offsets.
    expect(fn.bytes.start).toBeGreaterThan(readFileSync(join(root, "app/billing.py"), "utf8").indexOf("@audit\ndef tax_due"));
    const viaTax = result.targets.find((record) => record.identity.symbol_id === TOTAL)!;
    expect(viaTax.identity.via_helper?.function_sha256).toBe(function_sha256);
    expect(viaTax.identity).toMatchObject({ owner: "Invoice", property: "total", package_root: "", mutation_route: "position" });
  });

  it("gives a record that checks, and stops checking once the function's bytes move", () => {
    const { root, result } = change("net = net_total(self.lines)", "net = net_total(self.lines, 0)");
    const record = result.targets.find((target) => target.identity.symbol_id === TOTAL)!;
    expect(record.selection).toMatchObject({ reason: "text_changed", text_changed: true });
    expect(verifyTargetRecord(root, record)).toEqual({ ok: true });
    const moved = { ...record, identity: { ...record.identity, function_sha256: "0".repeat(64) } };
    expect(verifyTargetRecord(root, moved)).toMatchObject({ ok: false, refused: "record_mismatch" });
  });

  it("treats a docstring-only change and a comment-only change as not code", () => {
    const doc = change('"""Tax owed on an amount."""', '"""The tax owed on an amount, rounded."""').result;
    expect(doc.blocks.map((block) => block.status)).toEqual(["non_code"]);
    expect(doc.targets).toEqual([]);
    expect(doc.listed).toEqual([]);
    const comment = change("# Nothing is owed on a refund.", "# A refund owes nothing.").result;
    expect(comment.blocks.map((block) => block.status)).toEqual(["non_code"]);
    expect(comment.targets).toEqual([]);
    const classDoc = change('"""One invoice."""', '"""One invoice, with its lines."""').result;
    expect(classDoc.blocks.map((block) => block.status)).toEqual(["non_code"]);
  });

  it("maps a change inside a nested function to the function around it", () => {
    const { result } = change("return max(value, 0)", "return max(value, 1)");
    expect(result.blocks[0]).toMatchObject({ status: "mapped", symbols: [NET] });
    expect(result.listed.find((fn) => fn.symbol_id === NET)).toMatchObject({ change: "text_changed" });
    expect(ids(result)).toContain(TOTAL);
  });

  it("maps a changed decorator line to the function it decorates", () => {
    const { result } = change("@audit\ndef tax_due", "@functools.cache\ndef tax_due");
    expect(result.blocks[0]).toMatchObject({ status: "mapped", symbols: [TAX] });
    expect(result.listed.find((fn) => fn.symbol_id === TAX)).toMatchObject({ change: "text_changed" });
  });

  it("maps a method to Class.method and a new function as new", () => {
    const method = change("return net + tax_due(net)", "return net + tax_due(net) + 1").result;
    expect(method.blocks[0]).toMatchObject({ status: "mapped", symbols: [TOTAL] });
    expect(method.targets.find((record) => record.identity.symbol_id === TOTAL)?.selection.reason).toBe("text_changed");
    const added = change("class Invoice:", "def refund_handler(request):\n    return tax_due(-request[\"amount\"])\n\n\nclass Invoice:").result;
    const fresh = [...added.targets.map((record) => ({ id: record.identity.symbol_id, change: record.selection.reason })), ...added.listed.map((fn) => ({ id: fn.symbol_id, change: fn.change }))];
    expect(fresh).toContainEqual({ id: "sym:app/billing.py#refund_handler", change: "new_function" });
  });

  it("sees a statement that only moved to another depth as a change", () => {
    const { result } = change("    if amount <= 0:\n        return 0\n    return round", "    if amount <= 0:\n        return 0\n        return round");
    expect(result.blocks[0]).toMatchObject({ status: "mapped", symbols: [TAX] });
    expect(result.listed.find((fn) => fn.symbol_id === TAX)).toMatchObject({ change: "text_changed" });
  });

  it("reports what it cannot map as unknown: a second definition of a name, a lambda, module level", () => {
    const setter = change("self.days = 31 if value else 0", "self.days = 32 if value else 0").result;
    // The graph keeps the first `overdue`. The setter is a function that is no symbol: unknown, not "the class changed".
    expect(setter.blocks[0]).toMatchObject({ status: "unknown", unknown: "unrecognised_function" });
    expect(setter.blocks[0].symbols).toBeUndefined();
    expect(setter.complete).toBe(false);
    expect(setter.targets).toEqual([]);
    const classLambda = change("    def total(self):", "    key = lambda self, x: x + 1\n\n    def total(self):");
    const grown = repo(
      { ...BASE, "app/billing.py": swap(BILLING_PY, "    def total(self):", "    key = lambda self, x: x + 1\n\n    def total(self):") },
      { "app/billing.py": swap(BILLING_PY, "    def total(self):", "    key = lambda self, x: x + 2\n\n    def total(self):") }
    );
    expect(classLambda.result.blocks.length).toBeGreaterThan(0);
    expect(ok(opChangedTargets(grown.root, { base: grown.base, merged: grown.merged })).blocks[0]).toMatchObject({ status: "unknown", unknown: "unrecognised_function" });
    const twice = repo(
      { ...BASE, "app/billing.py": `${BILLING_PY}\n\ndef net_total(lines):\n    return 0\n` },
      { "app/billing.py": `${BILLING_PY}\n\ndef net_total(lines):\n    return 1\n` }
    );
    const second = ok(opChangedTargets(twice.root, { base: twice.base, merged: twice.merged }));
    expect(second.blocks[0]).toMatchObject({ status: "unknown", unknown: "unrecognised_function" });
    expect(second.targets).toEqual([]);
    const lambda = change('"INV-%s" % invoice.number', '"INV-%05d" % invoice.number').result;
    expect(lambda.blocks[0]).toMatchObject({ status: "unknown", unknown: "unrecognised_function" });
    const constant = change("RATE = 0.2", "RATE = 0.25").result;
    expect(constant.blocks[0]).toMatchObject({ status: "unknown", unknown: "module_level" });
    expect(constant.complete).toBe(false);
  });

  it("maps nothing where the grammar reports a syntax error", () => {
    const { result } = change("def tax_due(amount):", "def tax_due(amount:");
    expect(result.blocks.some((block) => block.unknown === "parse_error")).toBe(true);
    expect(result.targets).toEqual([]);
    expect(listedIds(result)).not.toContain(TAX);
    // A change elsewhere in a file that has an error in another function is still mapped.
    const elsewhere = repo(
      { ...BASE, "app/billing.py": swap(BILLING_PY, "def audit(fn):", "def audit(fn:") },
      { "app/billing.py": swap(swap(BILLING_PY, "def audit(fn):", "def audit(fn:"), "return net + tax_due(net)", "return net - tax_due(net)") }
    );
    const mapped = ok(opChangedTargets(elsewhere.root, { base: elsewhere.base, merged: elsewhere.merged }));
    expect(mapped.blocks[0]).toMatchObject({ status: "mapped", symbols: [TOTAL] });
  });

  it("does not give a function the comments that follow it, nor a line removed after it", () => {
    const tail = "\n\nLIMIT = 3\n    # an indented note\n    # another\n\n\ndef later():\n    return LIMIT\n";
    const at = repo({ ...BASE, "app/billing.py": BILLING_PY + tail }, { "app/billing.py": BILLING_PY + tail.replace("LIMIT = 3\n", "") });
    const result = ok(opChangedTargets(at.root, { base: at.base, merged: at.merged }));
    expect(result.blocks[0].status).toBe("unknown");
    expect(result.blocks[0].symbols).toBeUndefined();
    expect(result.targets).toEqual([]);
    const bytes = Buffer.from("def f(x):\n    return x + 1\n    # trailing\n\n\ndef g():\n    return 2\n");
    const described = describePythonTarget(bytes, "f");
    if (!described.ok) throw new Error(described.refused);
    expect(bytes.subarray(described.target.function.bytes.start, described.target.function.bytes.end).toString()).toBe("def f(x):\n    return x + 1");
    expect(described.target.function.lines).toEqual({ start: 1, end: 2 });
    // A function whose body is only its docstring keeps it.
    const stub = Buffer.from('def h():\n    """Only this."""\n# after\n');
    const only = describePythonTarget(stub, "h");
    if (!only.ok) throw new Error(only.refused);
    expect(stub.subarray(only.target.function.bytes.start, only.target.function.bytes.end).toString()).toBe('def h():\n    """Only this."""');
  });

  it("keeps comments as not code in a file with a syntax error elsewhere, and reads a very long expression", () => {
    const broken = swap(BILLING_PY, "def audit(fn):", "def audit(fn:");
    const at = repo({ ...BASE, "app/billing.py": broken }, { "app/billing.py": swap(broken, "# Nothing is owed on a refund.", "# A refund owes nothing.") });
    const result = ok(opChangedTargets(at.root, { base: at.base, merged: at.merged }));
    expect(result.blocks.map((block) => block.status)).toEqual(["non_code"]);
    const long = `X = ${Array.from({ length: 6000 }, () => "1").join(" + ")}\n\n\ndef f():\n    return X\n`;
    const parsed = parsePythonSource(long);
    expect(parsed?.byName.get("f")?.lines).toEqual({ start: 4, end: 5 });
  });

  it("maps JavaScript and TypeScript only when asked to, as the Actions chain does", () => {
    const at = repo(BASE, { "app/billing.py": swap(BILLING_PY, "RATE, 2)", "RATE, 3)") });
    const result = ok(opChangedTargets(at.root, { base: at.base, merged: at.merged, tsjsOnly: true }));
    expect(result.files).toEqual([{ path: "app/billing.py", change: "M", status: "unknown", unknown: "other_language", blocks: 0 }]);
    expect(result.targets).toEqual([]);
  });

  it("leaves Go as another language and reads a test file as a test file", () => {
    const { result } = change("RATE = 0.2", "RATE = 0.25", {
      "tool/main.go": "package main\n\nfunc Run() int {\n\treturn 2\n}\n",
      "tests/test_billing.py": swap(TEST_PY, "== 20.0", "== 25.0")
    });
    expect(result.files.find((file) => file.path === "tool/main.go")).toMatchObject({ status: "unknown", unknown: "other_language" });
    expect(result.blocks.find((block) => block.file === "tests/test_billing.py")?.status).toBe("test_file");
  });

  it("says so when the Python grammar is not loaded, and maps nothing in the file", async () => {
    const at = repo(BASE, { "app/billing.py": swap(BILLING_PY, "RATE, 2)", "RATE, 3)") });
    __resetTreeSitterForTests();
    try {
      const result = ok(opChangedTargets(at.root, { base: at.base, merged: at.merged }));
      expect(result.files).toEqual([{ path: "app/billing.py", change: "M", status: "unknown", unknown: "grammar_unavailable", blocks: 0 }]);
      expect(result.targets).toEqual([]);
      expect(parsePythonSource("x = 1\n")).toBeNull();
    } finally {
      await preloadTreeSitter(["python", "go"]);
    }
  });
});
