import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { describeTarget } from "../../src/local/contracts/targetRecord.js";

// Item 18: functions attached to an exported function or class, and an unnamed
// `module.exports = function`. Synthetic code only.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function analyze(files: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), "opro-b2-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries({ "package.json": JSON.stringify({ name: "k", version: "1.0.0", main: "index.js" }), ...files })) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return analyzeRepo(dir, { readContent: true });
}
type Graph = ReturnType<typeof analyzeRepo>;
const seen = (g: Graph, by: string) => g.nodes.filter((n) => n.properties.seen_by === by).map((n) => n.title).sort();
const codes = (g: Graph) => g.analysis?.not_supported?.by_code ?? {};

describe("functions attached to an exported function or class", () => {
  const SRC = [
    "function parse(s) { return s.trim().split(','); }",
    "parse.strict = function (s) { var out = parse(s); if (out.length === 0) throw new Error('empty'); return out; };",
    "parse.version = '1';",
    "module.exports = parse;",
    ""
  ].join("\n");
  it("are members of the owner, counted under the usual rules", () => {
    const g = analyze({ "index.js": SRC });
    expect(seen(g, "function_property")).toEqual(["parse.strict"]);
    const n = g.nodes.find((x) => x.external_id === "sym:index.js#parse.strict");
    expect(n?.denominator_eligible).toBe(true);
    expect(n?.properties.member_of).toBe("parse");
    expect(codes(g).owner_kind).toBeUndefined();
  });
  it("also on an exported class, ESM style", () => {
    const g = analyze({ "index.js": "export class Money { constructor(v) { this.v = v; } }\nMoney.of = function (v) { return v < 0 ? null : new Money(v); };\n" });
    expect(seen(g, "function_property")).toEqual(["Money.of"]);
  });
  it("stay disclosed when the owner is not a declaration the file owns, or the name is written twice", () => {
    const wrapped = analyze({ "index.js": "var make = build();\nmodule.exports = make;\nmake.run = function () { return 1 > 0; };\n" });
    expect(seen(wrapped, "function_property")).toEqual([]);
    expect(codes(wrapped).owner_kind).toBe(1);
    const twice = analyze({ "index.js": SRC + "parse.strict = function () { return []; };\n" });
    expect(seen(twice, "function_property")).toEqual([]);
    expect(codes(twice).duplicate_member).toBeGreaterThan(0);
  });
  it("have an exact site for the bound mutator", () => {
    const d = describeTarget(Buffer.from(SRC), "parse.strict");
    expect(d.ok).toBe(true);
    if (d.ok) expect(SRC.slice(d.target.function.bytes.start, d.target.function.bytes.end)).toMatch(/^function \(s\) \{[\s\S]*return out; \}$/);
  });
});

describe("an unnamed module.exports function", () => {
  it("is the module's default, like an unnamed export default", () => {
    const src = "module.exports = function (s) {\n  return s.length > 3 ? s.slice(0, 3) : s;\n};\n";
    const g = analyze({ "index.js": src });
    expect(seen(g, "unnamed_default_export")).toEqual(["default"]);
    expect(g.nodes.find((n) => n.external_id === "sym:index.js#default")?.denominator_eligible).toBe(true);
    expect(codes(g).unnamed_export).toBeUndefined();
    const d = describeTarget(Buffer.from(src), "default");
    expect(d.ok).toBe(true);
  });
  it("an arrow too, and the chained exports = module.exports = form", () => {
    expect(seen(analyze({ "index.js": "module.exports = (a) => (a > 1 ? 2 : 3);\n" }), "unnamed_default_export")).toEqual(["default"]);
    const chained = "exports = module.exports = function (a) { return a > 1 ? 2 : 3; };\n";
    expect(seen(analyze({ "index.js": chained }), "unnamed_default_export")).toEqual(["default"]);
    expect(describeTarget(Buffer.from(chained), "default").ok).toBe(true);
  });
  it("stays disclosed when the file writes module.exports more than once or not at the top level", () => {
    const twice = analyze({ "index.js": "module.exports = function () { return 1; };\nif (process.env.X) module.exports = function () { return 2; };\n" });
    expect(seen(twice, "unnamed_default_export")).toEqual([]);
    const nested = analyze({ "index.js": "if (process.env.X) { module.exports = function () { return 1 > 0; }; }\n" });
    expect(seen(nested, "unnamed_default_export")).toEqual([]);
    expect(codes(nested).unnamed_export).toBe(1);
  });
});
