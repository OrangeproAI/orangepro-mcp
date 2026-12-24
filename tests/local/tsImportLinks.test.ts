import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { reexportSpecifiers } from "../../src/local/analyze/reexports.js";
import { resetExportIndexCache } from "../../src/local/resolve/exportIndex.js";
import { resetResolverCaches } from "../../src/local/resolve/resolver.js";

/**
 * Item 63: a test that calls a function through an ordinary TypeScript import is linked to it.
 * Each case is one shape that 0.2.65 left unlinked.
 */

const dirs: string[] = [];
beforeEach(() => {
  resetResolverCaches();
  resetExportIndexCache();
});
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "opro-ts-imports-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const SRC = "export function totalPrice(items: number[], discount: number): number {\n  let sum = 0;\n  for (const i of items) sum += i;\n  return discount > 0 ? sum - sum * discount : sum;\n}\n";
const test = (from: string, multiline = false): string =>
  multiline
    ? `import { expect, it } from "vitest";\nimport {\n  totalPrice,\n} from "${from}";\nit("totals", () => {\n  expect(totalPrice([10, 20], 0.1)).toBe(27);\n});\n`
    : `import { expect, it } from "vitest";\nimport { totalPrice } from "${from}";\nit("totals", () => {\n  expect(totalPrice([10, 20], 0.1)).toBe(27);\n});\n`;
const pkg = (extra: Record<string, unknown> = {}): string => JSON.stringify({ name: "p", version: "1.0.0", devDependencies: { vitest: "1.0.0" }, ...extra });

function linked(dir: string): string[] {
  const frag = analyzeRepo(dir, { readContent: true });
  return frag.edges
    .filter((e) => e.relationship_type === "TESTED_BY" && e.evidence_strength === "hard")
    .map((e) => `${e.to_external_id} -> ${e.from_external_id}`)
    .sort();
}
const LINK = "test:test/price.test.ts -> sym:src/price.ts#totalPrice";

describe("item 63: test links through ordinary TypeScript imports", () => {
  it("an import without a file extension in a package with type: module, no tsconfig", () => {
    expect(linked(repo({ "package.json": pkg({ type: "module" }), "src/price.ts": SRC, "test/price.test.ts": test("../src/price") }))).toEqual([LINK]);
  }, 60_000);

  it("the repository's own root tsconfig.json is used (moduleResolution bundler)", () => {
    const tsconfig = JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true } });
    expect(linked(repo({ "package.json": pkg({ type: "module" }), "tsconfig.json": tsconfig, "src/price.ts": SRC, "test/price.test.ts": test("../src/price") }))).toEqual([LINK]);
  }, 60_000);

  it("a folder import through an index file that re-exports, with module ESNext and no moduleResolution", () => {
    const tsconfig = JSON.stringify({ compilerOptions: { target: "ESNext", module: "ESNext" }, include: ["src"] });
    const files = { "package.json": pkg(), "tsconfig.json": tsconfig, "src/price.ts": SRC, "src/index.ts": 'export * from "./price";\n', "test/price.test.ts": test("../src") };
    expect(linked(repo(files))).toEqual([LINK]);
  }, 60_000);

  it("an import wrapped over several lines, and an index that re-exports over several lines", () => {
    const files = {
      "package.json": pkg(),
      "src/price.ts": SRC,
      "src/index.ts": 'export {\n  totalPrice,\n} from "./price";\n',
      "test/price.test.ts": test("../src/index", true)
    };
    expect(linked(repo(files))).toEqual([LINK]);
  }, 60_000);

  it("a path alias from the root tsconfig.json", () => {
    const tsconfig = JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", baseUrl: ".", paths: { "@/*": ["src/*"] } } });
    const files = { "package.json": pkg({ type: "module" }), "tsconfig.json": tsconfig, "src/price.ts": SRC, "test/price.test.ts": test("@/price") };
    expect(linked(repo(files))).toEqual([LINK]);
  }, 60_000);

  it("a tsconfig.json with comments and trailing commas is still read", () => {
    const tsconfig = '{\n  // paths for the app\n  "compilerOptions": {\n    "module": "ESNext",\n    "moduleResolution": "Bundler",\n    "baseUrl": ".",\n    "paths": { "@/*": ["src/*"], },\n  },\n}\n';
    const files = { "package.json": pkg({ type: "module" }), "tsconfig.json": tsconfig, "src/price.ts": SRC, "test/price.test.ts": test("@/price") };
    expect(linked(repo(files))).toEqual([LINK]);
  }, 60_000);

  it("a test that only imports the function, or calls a same-named local function, links nothing", () => {
    const files = {
      "package.json": pkg({ type: "module" }),
      "src/price.ts": SRC,
      "test/price.test.ts": 'import { expect, it } from "vitest";\nimport { totalPrice } from "../src/price";\nit("exists", () => {\n  expect(typeof totalPrice).toBe("function");\n});\n',
      "test/local.test.ts": 'import { expect, it } from "vitest";\nfunction totalPrice(a: number[], b: number) { return 0; }\nit("local", () => {\n  expect(totalPrice([1], 0)).toBe(0);\n});\n'
    };
    expect(linked(repo(files))).toEqual([]);
  }, 60_000);

  it("a type declaration file is never taken for the source", () => {
    const files = {
      "package.json": pkg({ type: "module" }),
      "src/price.d.ts": "export declare function totalPrice(items: number[], discount: number): number;\n",
      "src/price.js": "export function totalPrice(items, discount) {\n  let sum = 0;\n  for (const i of items) sum += i;\n  return discount > 0 ? sum - sum * discount : sum;\n}\n",
      "test/price.test.ts": test("../src/price")
    };
    const links = linked(repo(files));
    expect(links.every((l) => !l.includes(".d.ts"))).toBe(true);
  }, 60_000);
});

describe("item 63: re-export lists over several lines", () => {
  it("reads `export { a, b } from` written over several lines", () => {
    expect(reexportSpecifiers('export {\n  a,\n  b,\n} from "./x";\nexport * from "./y";\n')).toEqual(["./x", "./y"]);
  });
  it("a file that defines something of its own is still not a re-export file", () => {
    expect(reexportSpecifiers('export {\n  a,\n} from "./x";\nexport const c = 1;\n')).toEqual([]);
  });
});
