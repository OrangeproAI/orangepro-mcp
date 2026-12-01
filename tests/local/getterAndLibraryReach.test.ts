import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { listFunctionSites } from "../../src/local/analyze/symbols.js";
import { describeTarget } from "../../src/local/contracts/targetRecord.js";
import { opChangedTargets } from "../../src/local/changedTargets.js";
import { opAnalyze, opInit } from "../../src/local/operations.js";

// Getters defined on the exported object (directly, or through a helper judged by its body),
// and library functions counted because a library package's entry reaches them. Synthetic code only.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "opro-b1-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
type Graph = ReturnType<typeof analyzeRepo>;
const getters = (g: Graph) => g.nodes.filter((n) => n.properties.seen_by === "exported_object_getter").map((n) => n.title).sort();
const counted = (g: Graph) => g.nodes.filter((n) => n.kind === "CodeSymbol" && n.denominator_eligible).map((n) => n.external_id.slice(4)).sort();
const reachCounted = (g: Graph) => g.nodes.filter((n) => n.properties.behavior_surface === "library_reach").map((n) => n.external_id.slice(4)).sort();
const pkg = (extra: Record<string, unknown> = {}) => JSON.stringify({ name: "k", version: "1.0.0", main: "index.js", ...extra });

const REQ = [
  "var req = Object.create(null);",
  "module.exports = req;",
  "function defineGetter(obj, name, getter) {",
  "  Object.defineProperty(obj, name, { configurable: true, enumerable: true, get: getter });",
  "}",
  "defineGetter(req, 'fresh', function () {",
  "  var status = this.res.statusCode;",
  "  return status >= 200 && status < 300;",
  "});",
  "defineGetter(req, 'stale', function stale() { return !this.fresh; });",
  ""
].join("\n");

describe("getters on the exported object", () => {
  it("are seen through a helper whose only statement defines a getter from its own parameters", () => {
    const g = analyzeRepo(repo({ "package.json": pkg(), "index.js": REQ }), { readContent: true });
    expect(getters(g)).toEqual(["req.fresh", "req.stale"]);
    const fresh = g.nodes.find((n) => n.external_id === "sym:index.js#req.fresh");
    expect(fresh?.properties).toMatchObject({ member_of: "req", start_line: 6, end_line: 9 });
    expect(fresh?.denominator_eligible).toBe(true);
    // The helper itself stays a helper: in the graph, never counted.
    expect(g.nodes.find((n) => n.external_id === "sym:index.js#defineGetter")?.properties.seen_by).toBe("local_helper");
  });

  it("judge the helper by its body, never its name", () => {
    const renamed = REQ.replace(/defineGetter/g, "wire");
    expect(getters(analyzeRepo(repo({ "package.json": pkg(), "index.js": renamed }), { readContent: true }))).toEqual(["req.fresh", "req.stale"]);
    // Same name, but the body does more than define a getter: not read, and disclosed.
    const busy = REQ.replace("  Object.defineProperty(obj, name,", "  log(name);\n  Object.defineProperty(obj, name,");
    const g = analyzeRepo(repo({ "package.json": pkg(), "index.js": busy }), { readContent: true });
    expect(getters(g)).toEqual([]);
    expect(g.analysis?.not_supported?.by_code).toEqual({ helper_defined: 2 });
    // The getter must come from the helper's own parameter, not a fixed function.
    const fixed = REQ.replace("get: getter", "get: function () { return 1; }");
    expect(getters(analyzeRepo(repo({ "package.json": pkg(), "index.js": fixed }), { readContent: true }))).toEqual([]);
  });

  it("are seen in the direct form, with a function value or a get() method", () => {
    const src = [
      "var res = {};",
      "module.exports = res;",
      "Object.defineProperty(res, 'size', { get: function () { return this.items.length * 2; } });",
      "Reflect.defineProperty(res, 'empty', { get() { return this.items.length === 0; } });",
      "Object.defineProperty(other, 'x', { get: function () { return 1; } });",
      ""
    ].join("\n");
    expect(getters(analyzeRepo(repo({ "package.json": pkg(), "index.js": src }), { readContent: true }))).toEqual(["res.empty", "res.size"]);
    // A write whose name cannot be read could replace any member: nothing on that object is read as a getter.
    const open = src + "Object.defineProperty(res, name, { get: function () { return 1; } });\n";
    expect(getters(analyzeRepo(repo({ "package.json": pkg(), "index.js": open }), { readContent: true }))).toEqual([]);
  });

  it("go through the plumbing check like any newly counted function", () => {
    const src = REQ.replace("function stale() { return !this.fresh; }", "function stale() { return this._stale; }");
    const g = analyzeRepo(repo({ "package.json": pkg(), "index.js": src }), { readContent: true });
    const stale = g.nodes.find((n) => n.external_id === "sym:index.js#req.stale");
    expect(stale?.denominator_eligible).toBe(false);
    expect(stale?.properties.denominator_reason_code).toBe("trivial_body");
  });

  it("are a duplicate, not a getter, when the same name is written twice", () => {
    const src = REQ + "req.fresh = function () { return false; };\n";
    const g = analyzeRepo(repo({ "package.json": pkg(), "index.js": src }), { readContent: true });
    expect(getters(g)).toEqual(["req.stale"]);
    expect(g.analysis?.not_supported?.by_code?.duplicate_member).toBe(1);
  });

  it("have an exact site, so a target record binds the getter's own bytes", () => {
    const site = listFunctionSites(REQ).sites.find((s) => s.name === "req.fresh");
    expect(site).toBeDefined();
    const described = describeTarget(Buffer.from(REQ), "req.fresh");
    expect(described.ok).toBe(true);
    if (!described.ok) return;
    expect(REQ.slice(described.target.function.bytes.start, described.target.function.bytes.end)).toMatch(/^function \(\) \{[\s\S]*status < 300;\n\}$/);
  });

  it("are the target of a merge that changes a getter's body", () => {
    const dir = repo({ "package.json": pkg(), "index.js": REQ, ".gitignore": ".orangepro/\n.orangeproignore\n" });
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", ...a], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "a");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "index.js"), REQ.replace("status < 300", "status < 300 || status === 304"));
    git("commit", "-qam", "b");
    const merged = git("rev-parse", "HEAD");
    const deps = { clock: () => "2026-11-24T00:00:00.000Z", env: {} };
    opInit(dir, deps);
    opAnalyze(dir, { source: dir }, deps);
    const result = opChangedTargets(dir, { base, merged });
    if ("refused" in result) throw new Error(`refused: ${result.refused}`);
    expect(result.targets.map((t) => t.identity.symbol_id)).toEqual(["sym:index.js#req.fresh"]);
    expect(readFileSync(path.join(dir, "index.js"), "utf8")).toContain("status === 304");
  }, 60_000);
});

const ENTRY = "import { price } from './lib/price.js';\nexport function total(a) { return price(a) + 1; }\n";
const PRICE = [
  "import { round } from './helpers/round.js';",
  "import type { Kind } from './kinds.js';",
  "export function price(a) { return round(a) * 2; }",
  "export function same(a) { return price(a); }",
  "/** @private */",
  "export function hidden(a) { return a > 1 ? a : 0; }",
  ""
].join("\n");
const ROUND = "export function round(a) { return a > 9 ? 9 : Math.floor(a); }\n";
const MODEL = "export function shape(a) { return a.kind === 'x' ? 1 : 2; }\n";
const libFiles = (manifest: string) => ({
  "package.json": manifest,
  "index.js": ENTRY,
  "lib/price.js": PRICE.replace("import { round }", "import { shape } from './models/shape.js';\nimport { round }"),
  "lib/kinds.js": "export function kindOf(a) { return a.kind === 'x' ? 1 : 2; }\n",
  "lib/helpers/round.js": ROUND,
  "lib/models/shape.js": MODEL,
  "lib/unreached.js": "export function far(a) { return a > 1 ? 2 : 3; }\n",
  "test/price.test.js": "import { price } from '../lib/price.js';\n"
});

describe("library functions reached from a package's entry", () => {
  it("count when a library package's entry reaches their file through imports, judged by body", () => {
    const g = analyzeRepo(repo(libFiles(pkg())), { readContent: true });
    // price computes; same passes its argument straight to a counted function; hidden is documented private.
    expect(reachCounted(g)).toEqual(["lib/price.js#price"]);
    expect(counted(g)).toContain("index.js#total");
    const same = g.nodes.find((n) => n.external_id === "sym:lib/price.js#same");
    expect(same?.denominator_eligible).toBe(false);
    expect(same?.properties.denominator_reason_code).toBe("trivial_body");
    expect(g.nodes.find((n) => n.external_id === "sym:lib/price.js#hidden")?.properties.denominator_reason_code).toBe("documented_private");
  });

  it("skip type-only imports, files nothing reaches, and the existing folder rules (helpers, utils, models)", () => {
    const g = analyzeRepo(repo(libFiles(pkg())), { readContent: true });
    const ids = counted(g);
    expect(ids).not.toContain("lib/helpers/round.js#round");
    expect(g.nodes.find((n) => n.external_id === "sym:lib/helpers/round.js#round")?.properties.denominator_reason_code).toBe("infra_behavior_surface");
    expect(ids).not.toContain("lib/kinds.js#kindOf");
    expect(ids).not.toContain("lib/unreached.js#far");
    expect(ids).not.toContain("lib/models/shape.js#shape");
    expect(g.nodes.find((n) => n.external_id === "sym:lib/models/shape.js#shape")?.properties.denominator_reason_code).toBe("infra_behavior_surface");
  });

  it("never widen an app: a package marked private counts nothing more", () => {
    const g = analyzeRepo(repo(libFiles(pkg({ private: true }))), { readContent: true });
    expect(reachCounted(g)).toEqual([]);
    expect(counted(g)).toEqual(["index.js#total"]);
  });

  it("stay inside their own package in a monorepo", () => {
    const g = analyzeRepo(
      repo({
        "package.json": JSON.stringify({ name: "root", private: true }),
        "packages/lib/package.json": pkg(),
        "packages/lib/index.js": "import { core } from './core.js';\nimport { appOnly } from '../app/src/app.js';\nexport function run(a) { return core(a) + appOnly(a); }\n",
        "packages/lib/core.js": "export function core(a) { return a > 1 ? a * 2 : 0; }\n",
        "packages/app/package.json": pkg({ private: true }),
        "packages/app/src/app.js": "export function appOnly(a) { return a > 2 ? a : 1; }\n"
      }),
      { readContent: true }
    );
    expect(reachCounted(g)).toEqual(["packages/lib/core.js#core"]);
  });

  it("follow require() and import() as well as import and export-from", () => {
    const g = analyzeRepo(
      repo({
        "package.json": pkg(),
        "index.js": "var a = require('./lib/a');\nexports.run = function (x) { return a.a(x) + 1; };\nexport { b } from './lib/b.js';\nconst c = () => import('./lib/c.js');\n",
        "lib/a.js": "exports.a = function (x) { return x > 1 ? 2 : 3; };\n",
        "lib/b.js": "export function b(x) { return x > 1 ? 2 : 3; }\n",
        "lib/c.js": "export function c(x) { return x > 1 ? 2 : 3; }\n"
      }),
      { readContent: true }
    );
    expect(counted(g)).toEqual(expect.arrayContaining(["lib/a.js#a", "lib/b.js#b", "lib/c.js#c"]));
  });
});

describe("calls through a whole-module require", () => {
  const links = (g: Graph) => g.edges.filter((e) => e.relationship_type === "CALLS").map((e) => `${e.from_external_id.slice(4)}>${e.to_external_id.slice(4)}`).sort();
  it("link to the function the module hands out with one module.exports = name", () => {
    const g = analyzeRepo(
      repo({
        "package.json": pkg({ private: true }),
        "index.js": "var make = require('./lib/make');\nexports.run = function (a) { return make(a) + 1; };\n",
        "lib/make.js": "function make(a) { return a > 1 ? 2 : 3; }\nmodule.exports = make;\nmodule.exports.extra = 1;\n"
      }),
      { readContent: true }
    );
    expect(links(g)).toEqual(["index.js#run>lib/make.js#make"]);
  });
  it("link nothing when the module's export cannot be read without guessing", () => {
    const twoWrites = "function make(a) { return a > 1 ? 2 : 3; }\nfunction other(a) { return a; }\nmodule.exports = make;\nif (process.env.X) module.exports = other;\n";
    const notAName = "module.exports = function make(a) { return a > 1 ? 2 : 3; };\n";
    const reassigned = "var make = require('./lib/make');\nmake = wrap(make);\nexports.run = function (a) { return make(a) + 1; };\n";
    for (const [index, lib] of [
      ["var make = require('./lib/make');\nexports.run = function (a) { return make(a) + 1; };\n", twoWrites],
      ["var make = require('./lib/make');\nexports.run = function (a) { return make(a) + 1; };\n", notAName],
      [reassigned, "function make(a) { return a > 1 ? 2 : 3; }\nmodule.exports = make;\n"]
    ]) {
      const g = analyzeRepo(repo({ "package.json": pkg({ private: true }), "index.js": index, "lib/make.js": lib }), { readContent: true });
      expect(links(g)).toEqual([]);
    }
  });
});
