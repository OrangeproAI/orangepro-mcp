import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";
import type { TargetDescription } from "../../src/local/contracts/targetRecord.js";
import { describePythonSystemTarget, isPythonPath, planPythonEdit, pythonEntry, pythonMarkedBytes } from "../../src/local/system/pythonTarget.js";

const SERVER = `#!/usr/bin/python
"""A small service."""
from __future__ import annotations

# Pip
import os


def list_items(ids):
    """Return the items that were not asked about."""
    global seen
    if use_cache("itemCache"):
        items = cached  # reuse
    else:
        items = fetch()
    return [x for x in items if x not in ids]  # keep the rest


def use_cache(flag_name: str):
    # ask the flag service
    client = get_client()
    return client.get_boolean_value(flag_name, False)


def one_line(): return 1


def only_doc():
    """Nothing here."""


if __name__ == "__main__":
    serve_forever()
`;

const file = Buffer.from(SERVER, "utf8");
const target = (name: string): TargetDescription => {
  const d = describePythonSystemTarget(file, name);
  if (!d.ok) throw new Error(d.refused);
  return d.target;
};
const edit = (original: string, replacement: string, t: TargetDescription) => {
  const start = file.indexOf(Buffer.from(original, "utf8"), t.body!.bytes.start);
  return planPythonEdit(file, t, "server.py", { start, end: start + Buffer.byteLength(original), original_text: original, replacement_text: replacement });
};

beforeAll(async () => {
  await preloadTreeSitter(["python"]);
});

describe("a Python target for system-probe", () => {
  it("knows a Python path by its ending", () => {
    expect(isPythonPath("src/app/server.py")).toBe(true);
    expect(isPythonPath("server.pyc")).toBe(false);
    expect(isPythonPath("charge.js")).toBe(false);
  });

  it("describes a function to the byte and refuses a name that is not there", () => {
    const t = target("use_cache");
    expect(file.subarray(t.function.bytes.start, t.function.bytes.end).toString()).toMatch(/^def use_cache[\s\S]*False\)$/);
    expect(describePythonSystemTarget(file, "missing")).toEqual({ ok: false, refused: "symbol_not_found" });
  });

  it("plans one exact edit inside the function and gives a diff of that line only", () => {
    const planned = edit("return client", "return not client", target("use_cache"));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.parses).toBe(true);
    expect(planned.plan.operator).toBe("edit");
    expect(planned.plan.diff).toContain("-    return client.get_boolean_value(flag_name, False)");
    expect(planned.plan.diff).toContain("+    return not client.get_boolean_value(flag_name, False)");
    expect(planned.plan.mutated.toString()).toBe(SERVER.replace("return client", "return not client"));
  });

  it("refuses an edit outside the function, one that changes nothing, and one in a comment", () => {
    const t = target("use_cache");
    const outside = file.indexOf(Buffer.from("items = fetch()"));
    expect(planPythonEdit(file, t, "server.py", { start: outside, end: outside + 5, original_text: "items", replacement_text: "stuff" })).toMatchObject({ ok: false, refused: "edit_outside_body" });
    expect(edit("flag_name, False", "flag_name, False", t)).toMatchObject({ ok: false, refused: "no_op_mutation" });
    expect(edit("# reuse", "# use again", target("list_items"))).toMatchObject({ ok: false, refused: "no_op_mutation" });
    expect(edit("# keep the rest", "# keep them all", target("list_items"))).toMatchObject({ ok: false });
    expect(edit("flag_name,  False".replace("  ", " "), "flag_name,   False", t)).toMatchObject({ ok: false, refused: "no_op_mutation" });
  });

  it("refuses an edit whose text is not the text at that place, and one that spans two statements", () => {
    const t = target("use_cache");
    const at = file.indexOf(Buffer.from("return client"));
    expect(planPythonEdit(file, t, "server.py", { start: at, end: at + 6, original_text: "retern", replacement_text: "yield" })).toMatchObject({ ok: false, refused: "edit_mismatch" });
    expect(edit("get_client()\n    return client", "get_client()\n    return not client", t)).toMatchObject({ ok: false, refused: "not_single_site" });
  });

  it("refuses an edit that re-nests the code around it", () => {
    const t = target("list_items");
    expect(edit("        items = cached  # reuse\n    else:\n", "        items = cached\n", t)).toMatchObject({ ok: false });
    expect(edit("items = cached", "items = cached; seen = 1", t)).toMatchObject({ ok: false, refused: "not_single_site" });
  });

  it("reports an edit that no longer parses as an invalid fault, not a refusal", () => {
    const planned = edit("flag_name, False)", "flag_name, False", target("use_cache"));
    expect(planned.ok && planned.plan.parses).toBe(false);
  });

  it("puts the entry marker before the first statement, after the documentation string", () => {
    const t = target("list_items");
    const entry = pythonEntry(file, t)!;
    expect(entry.indent).toBe("    ");
    expect(file.subarray(entry.offset).toString().startsWith("    global seen")).toBe(true);
    expect(pythonEntry(file, target("one_line"))).toBeNull();
    expect(pythonEntry(file, target("only_doc"))).toBeNull();
  });

  it("adds both markers, the load marker after the documentation string and __future__ import", () => {
    const t = target("use_cache");
    const marked = pythonMarkedBytes(file, pythonEntry(file, t)!);
    expect(marked.ok).toBe(true);
    if (!marked.ok) return;
    const text = marked.bytes.toString();
    expect(text.indexOf("from __future__")).toBeLessThan(text.indexOf('"/loaded"'));
    expect(text.indexOf('"/loaded"')).toBeLessThan(text.indexOf("\nimport os\n"));
    expect(text).toContain('    try:\n        (lambda o: o.environ.get("OPRO_SYSTEM_MARK") and o.close(o.open(o.environ["OPRO_SYSTEM_MARK"] + "/ran", o.O_WRONLY | o.O_CREAT, 0o644)))(__import__("os"))\n    except:\n        pass\n    client = get_client()');
    // Nothing but the two blocks was added.
    const stripped = text.replace(/^[ \t]*try:\n[ \t]*\(lambda o: [^\n]*\n[ \t]*except:\n[ \t]*pass\n/gm, "");
    expect(stripped).toBe(SERVER);
  });

  it("keeps a tab-indented function's marker in tabs", () => {
    const tabbed = Buffer.from("def f(a):\n\tb = a\n\treturn b\n");
    const d = describePythonSystemTarget(tabbed, "f");
    if (!d.ok) throw new Error(d.refused);
    const marked = pythonMarkedBytes(tabbed, pythonEntry(tabbed, d.target)!);
    expect(marked.ok && marked.bytes.toString()).toContain("\ttry:\n\t\t(lambda o: ");
  });

  it("does not take an f-string for documentation, refuses a name defined twice, and a file that binds __import__", () => {
    const fstring = Buffer.from('def f(a):\n    f"{a.nope}"\n    return a\n');
    const d = describePythonSystemTarget(fstring, "f");
    if (!d.ok) throw new Error(d.refused);
    expect(fstring.subarray(pythonEntry(fstring, d.target)!.offset).toString().startsWith('    f"{a.nope}"')).toBe(true);
    const twice = Buffer.from("import sys\nif sys.platform == 'x':\n    def f():\n        return 1\nelse:\n    def f():\n        return 2\n");
    expect(describePythonSystemTarget(twice, "f")).toEqual({ ok: false, refused: "ambiguous_name" });
    const setter = Buffer.from("class C:\n    @property\n    def v(self):\n        return 1\n    @v.setter\n    def v(self, x):\n        self.x = x\n    def w(self):\n        return 2\n");
    expect(describePythonSystemTarget(setter, "C.v")).toEqual({ ok: false, refused: "ambiguous_name" });
    expect(describePythonSystemTarget(setter, "C.w").ok).toBe(true);
    const rebinds = Buffer.from("__import__ = None\ndef f(a):\n    return a\n");
    const r = describePythonSystemTarget(rebinds, "f");
    if (!r.ok) throw new Error(r.refused);
    expect(pythonMarkedBytes(rebinds, pythonEntry(rebinds, r.target)!)).toMatchObject({ ok: false });
  });

  it("refuses to mark a file that uses the name __import__ in its code, however it is bound, and not one that only writes it in text", () => {
    const sources = ["def f(a, __import__):\n    return a\n", "def f(a):\n    for __import__ in [None]:\n        pass\n    return a\n", "def f(a):\n    __import__, z = a, 1\n    return z\n", "m = __import__('json')\ndef f(a):\n    return a\n"];
    for (const source of sources) {
      const bytes = Buffer.from(source);
      const d = describePythonSystemTarget(bytes, "f");
      if (!d.ok) throw new Error(d.refused);
      expect(pythonMarkedBytes(bytes, pythonEntry(bytes, d.target)!), source).toMatchObject({ ok: false });
    }
    const text = Buffer.from("NOTE = 'uses __import__ nowhere'  # __import__\ndef f(a):\n    return a\n");
    const d = describePythonSystemTarget(text, "f");
    if (!d.ok) throw new Error(d.refused);
    expect(pythonMarkedBytes(text, pythonEntry(text, d.target)!).ok).toBe(true);
  });

  it("takes a documentation string written in brackets for what it is", () => {
    const bytes = Buffer.from('("module doc")\nfrom __future__ import annotations\n\ndef f(a):\n    ("doc")\n    return a\n');
    const d = describePythonSystemTarget(bytes, "f");
    if (!d.ok) throw new Error(d.refused);
    const entry = pythonEntry(bytes, d.target)!;
    expect(bytes.subarray(entry.offset).toString().startsWith("    return a")).toBe(true);
    const marked = pythonMarkedBytes(bytes, entry);
    expect(marked.ok && marked.bytes.toString().startsWith('("module doc")\nfrom __future__ import annotations\n\ntry:')).toBe(true);
  });

  it("accepts an edit in the heading of an if, and still refuses one that reaches into its block", () => {
    const t = target("list_items");
    const heading = edit('if use_cache("itemCache")', 'if not use_cache("itemCache")', t);
    expect(heading.ok && heading.plan.parses).toBe(true);
    expect(edit('use_cache("itemCache"):\n        items = cached', 'use_cache("itemCache"):\n        items = fetch()', t)).toMatchObject({ ok: false, refused: "not_single_site" });
  });

  const python = spawnSync("python3", ["--version"]).status === 0;
  it.skipIf(!python)("a real interpreter loads the marked file, writes both markers, and never raises without the variable", () => {
    const t = target("use_cache");
    const planned = edit("return client", "return not client", t);
    if (!planned.ok) throw new Error(planned.message);
    const marked = pythonMarkedBytes(planned.plan.mutated, pythonEntry(file, t)!);
    if (!marked.ok) throw new Error(marked.reason);
    const dir = mkdtempSync(join(tmpdir(), "opro-pymark-"));
    writeFileSync(join(dir, "server.py"), marked.bytes);
    const driver = "import server\nclass C:\n    def get_boolean_value(self, n, d):\n        return False\nserver.get_client = lambda: C()\nprint(server.use_cache('x'))\n";
    const run = (env: NodeJS.ProcessEnv) => spawnSync("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(dir)})\n${driver}`], { encoding: "utf8", env });
    const mark = mkdtempSync(join(tmpdir(), "opro-pymark-out-"));
    const withMark = run({ PATH: process.env.PATH, OPRO_SYSTEM_MARK: mark });
    expect(withMark.stderr).toBe("");
    expect(withMark.stdout.trim()).toBe("True");
    expect(existsSync(join(mark, "loaded"))).toBe(true);
    expect(existsSync(join(mark, "ran"))).toBe(true);
    const without = run({ PATH: process.env.PATH });
    expect(without.stdout.trim()).toBe("True");
    const unwritable = run({ PATH: process.env.PATH, OPRO_SYSTEM_MARK: join(mark, "no", "such", "folder") });
    expect(unwritable.stdout.trim()).toBe("True");
  });

  it.skipIf(!python)("the marker writes under names a file rebinds, and leaves locals() and the module's names as they were", () => {
    const cases: Array<[string, string, string]> = [
      ["from os import open\ndef f(p):\n    return p + 1\n", "f", "print(m.f(1))"],
      ["def f(p):\n    x = 1\n    if p:\n        open = None\n    return x\n", "f", "print(m.f(0))"],
      ["def f(p):\n    global open\n    return p\n", "f", "print(m.f(3))"],
      ["Exception = None\nos = None\ndef f(p):\n    return sorted(locals())\n", "f", "print(m.f(1))"],
      ["def f(p):\n    return p\nNAMES = [k for k in dir() if not k.startswith('__')]\n", "f", "print(m.NAMES, m.f(1))"]
    ];
    for (const [source, name, call] of cases) {
      const bytes = Buffer.from(source);
      const d = describePythonSystemTarget(bytes, name);
      if (!d.ok) throw new Error(d.refused);
      const marked = pythonMarkedBytes(bytes, pythonEntry(bytes, d.target)!);
      if (!marked.ok) throw new Error(marked.reason);
      const run = (body: Buffer, mark?: string) => {
        const dir = mkdtempSync(join(tmpdir(), "opro-pymark-"));
        writeFileSync(join(dir, "m.py"), body);
        return spawnSync("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(dir)})\nimport m\n${call}\n`], { encoding: "utf8", env: { PATH: process.env.PATH, ...(mark ? { OPRO_SYSTEM_MARK: mark } : {}) } });
      };
      const mark = mkdtempSync(join(tmpdir(), "opro-pymark-out-"));
      const plain = run(bytes);
      const withMark = run(marked.bytes, mark);
      expect(withMark.stderr, source).toBe("");
      expect(withMark.stdout, source).toBe(plain.stdout);
      expect(existsSync(join(mark, "loaded")), source).toBe(true);
      expect(existsSync(join(mark, "ran")), source).toBe(true);
    }
  });
});
