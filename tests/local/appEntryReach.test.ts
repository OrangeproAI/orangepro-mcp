import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { extractCalls } from "../../src/local/analyze/callGraph.js";
import { wrappedExportNames } from "../../src/local/analyze/exportShapes.js";
import { extractSymbolsWithMeta } from "../../src/local/analyze/symbols.js";
import { opChangedTargets } from "../../src/local/changedTargets.js";
import { opAnalyze, opInit } from "../../src/local/operations.js";

// A private app's functions counted by what its router entry files reach; exports through a wrapper;
// a rendered element as a link for following a change; a component that only hands its props on.
// Synthetic code only.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "opro-ae-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
type Graph = ReturnType<typeof analyzeRepo>;
const node = (g: Graph, id: string) => g.nodes.find((n) => n.external_id === `sym:${id}`);
const appCounted = (g: Graph) => g.nodes.filter((n) => n.properties.behavior_surface === "app_reach").map((n) => n.external_id.slice(4)).sort();
const renders = (g: Graph) => g.edges.filter((e) => e.relationship_type === "RENDERS").map((e) => `${e.from_external_id.slice(4)} -> ${e.to_external_id.slice(4)}`).sort();

const BOARD = [
  'import { memo } from "react";',
  'import { Card, Tabs } from "./ui/card";',
  'import { isDone } from "@/lib/status";',
  "function BoardImpl({ items }) {",
  "  const open = items.filter((i) => !isDone(i));",
  '  return <Card title="open"><Tabs value={open.length} />{open.map((i) => <Row item={i} />)}</Card>;',
  "}",
  "function Row({ item }) {",
  "  return item.hidden ? null : <li>{item.name}</li>;",
  "}",
  "const Board = memo(BoardImpl);",
  "export { Board };",
  ""
].join("\n");
const CARD = [
  'import { cn } from "@/lib/cn";',
  "export function Card({ className, ...props }) {",
  '  return <div className={cn("card", className)} {...props} />;',
  "}",
  "export function Tabs({ value, ...props }) {",
  "  return value > 0 ? <div {...props}>{value}</div> : null;",
  "}",
  ""
].join("\n");
const app = (manifest: Record<string, unknown> = { private: true }, entryFolder = "app") => ({
  "package.json": JSON.stringify({ name: "shop", version: "1.0.0", ...manifest }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] }, jsx: "preserve", allowJs: true } }),
  [`${entryFolder}/page.tsx`]: 'import { Board } from "@/components/board";\nexport default function Page() {\n  return <Board items={[]} />;\n}\n',
  [`${entryFolder}/api/items/route.ts`]: 'import { priceOf } from "@/lib/price";\nexport async function GET() {\n  return Response.json(priceOf(2));\n}\n',
  "components/board.tsx": BOARD,
  "components/ui/card.tsx": CARD,
  "lib/status.ts": 'export function isDone(i) {\n  return i.state === "done" || i.state === "failed";\n}\n',
  "lib/price.ts": "export function priceOf(a) {\n  return a > 9 ? a * 2 : a;\n}\n",
  "lib/cn.ts": 'export function cn(...parts) {\n  return parts.filter(Boolean).join(" ");\n}\n',
  "lib/unused.ts": "export function far(a) {\n  return a > 1 ? 2 : 3;\n}\n"
});

describe("a private app's router entry files", () => {
  it("seed the reach walk, through an import alias, and what is reached counts when judged by body", () => {
    const g = analyzeRepo(repo(app()), { readContent: true });
    const ids = appCounted(g);
    expect(ids).toContain("lib/status.ts#isDone");
    expect(ids).toContain("lib/price.ts#priceOf");
    expect(ids).toContain("components/ui/card.tsx#Tabs");
    expect(ids).toContain("lib/cn.ts#cn");
    // Nothing imports it: not reached, not counted.
    expect(node(g, "lib/unused.ts#far")?.denominator_eligible).toBe(false);
    expect(node(g, "lib/status.ts#isDone")?.denominator_reason).toContain("router entry files");
  });

  it("leave a component that only hands its props on uncounted, as a trivial body", () => {
    const g = analyzeRepo(repo(app()), { readContent: true });
    const card = node(g, "components/ui/card.tsx#Card");
    expect(card?.denominator_eligible).toBe(false);
    expect(card?.properties.denominator_reason_code).toBe("trivial_body");
    // The same file's component that decides something counts.
    expect(node(g, "components/ui/card.tsx#Tabs")?.denominator_eligible).toBe(true);
  });

  it("keep a library's reached component counted even when it only hands its props on", () => {
    // Counted by library reach since 0.2.63: what is already counted is never re-judged.
    const g = analyzeRepo(
      repo({
        "package.json": JSON.stringify({ name: "ui-kit", version: "1.0.0", main: "index.js" }),
        "index.js": 'import { Card } from "./card.jsx";\nexport function make(a) {\n  return a > 1 ? Card : null;\n}\n',
        "card.jsx": CARD.replace('import { cn } from "@/lib/cn";', "const cn = (...p) => p.join(' ');")
      }),
      { readContent: true }
    );
    expect(node(g, "card.jsx#Card")?.denominator_eligible).toBe(true);
    expect(node(g, "card.jsx#Card")?.properties.behavior_surface).toBe("library_reach");
  });

  it("count a function exported only through a wrapper call, under its own name", () => {
    const g = analyzeRepo(repo(app()), { readContent: true });
    const impl = node(g, "components/board.tsx#BoardImpl");
    expect(impl?.properties.seen_by).toBe("wrapped_export");
    expect(impl?.denominator_eligible).toBe(true);
    // A helper nothing exports stays a helper.
    expect(node(g, "components/board.tsx#Row")?.properties.seen_by).toBe("local_helper");
  });

  it("widen nothing without a router folder, and nothing in a package that is not private", () => {
    const noRouter = analyzeRepo(repo(app({ private: true }, "screens")), { readContent: true });
    expect(appCounted(noRouter)).toEqual([]);
    expect(node(noRouter, "components/board.tsx#BoardImpl")?.properties.seen_by).toBe("local_helper");
    const library = analyzeRepo(repo(app({})), { readContent: true });
    expect(appCounted(library)).toEqual([]);
    expect(node(library, "lib/status.ts#isDone")?.denominator_eligible).toBe(false);
  });

  it("need a default-exported function or an HTTP method handler in the entry file", () => {
    const files = app();
    files["app/page.tsx"] = 'import { Board } from "@/components/board";\nexport const title = "x";\nexport function helper() {\n  return <Board items={[]} />;\n}\n';
    files["app/api/items/route.ts"] = 'import { priceOf } from "@/lib/price";\nexport const size = priceOf(2);\n';
    const g = analyzeRepo(repo(files), { readContent: true });
    expect(appCounted(g)).toEqual([]);
  });
});

describe("a rendered element", () => {
  it("links the function that renders it, by its own link kind, never as a call", () => {
    const g = analyzeRepo(repo(app()), { readContent: true });
    expect(renders(g)).toEqual([
      "app/page.tsx#Page -> components/board.tsx#BoardImpl",
      "components/board.tsx#BoardImpl -> components/board.tsx#Row",
      "components/board.tsx#BoardImpl -> components/ui/card.tsx#Card",
      "components/board.tsx#BoardImpl -> components/ui/card.tsx#Tabs"
    ]);
    const calls = g.edges.filter((e) => e.relationship_type === "CALLS" || e.relationship_type === "HELPER_CALLS").map((e) => `${e.from_external_id} ${e.to_external_id}`);
    expect(calls.some((c) => c.endsWith("#Row") || c.endsWith("#Card") || c.endsWith("#Tabs"))).toBe(false);
  });

  it("is read from the tag: capitalised, in scope, once per pair, and apart from the calls", () => {
    const calls = extractCalls("function A({ Slot }) {\n  const Local = pick();\n  return <div><B /><B /><Slot /><Local /><ns.C /></div>;\n}\n", true);
    expect(calls.filter((c) => c.via === "render")).toEqual([{ caller: "A", callee: "B", via: "render" }]);
    expect(calls.filter((c) => c.via !== "render")).toEqual([{ caller: "A", callee: "pick", via: "free" }]);
  });

  it("lets a change inside a helper component be followed to the counted function that renders it", () => {
    const dir = repo({ ...app(), ".gitignore": ".orangepro/\n.orangeproignore\n" });
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", ...a], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "a");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "components/board.tsx"), BOARD.replace("item.hidden ? null", "item.hidden || item.archived ? null"));
    git("commit", "-qam", "b");
    const merged = git("rev-parse", "HEAD");
    const deps = { clock: () => "2026-12-06T00:00:00.000Z", env: {} };
    opInit(dir, deps);
    opAnalyze(dir, { source: dir }, deps);
    const result = opChangedTargets(dir, { base, merged });
    if ("refused" in result) throw new Error(`refused: ${result.refused}`);
    expect(result.targets.map((t) => t.identity.symbol_id)).toEqual(["sym:components/board.tsx#BoardImpl"]);
  }, 60_000);
});

describe("the two body readings", () => {
  const sf = (text: string) => ts.createSourceFile("x.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  it("name the function a wrapper call exports, only when the call is handed exactly one name", () => {
    expect([...wrappedExportNames(sf("const A = memo(AImpl);\nexport { A };\nexport const B = memo(forwardRef(BImpl));\nexport default A;\n"))]).toEqual([
      ["BImpl", ["B"]],
      ["AImpl", ["A", "default"]]
    ]);
    expect([...wrappedExportNames(sf("export const C = connect(mapState)(CImpl);\nexport const D = pair(X, Y);\nconst E = memo(EImpl);\n"))]).toEqual([]);
  });

  it("call a body trivial only when it returns one element built from fixed and stored values", () => {
    const trait = (source: string) =>
      extractSymbolsWithMeta(`export function C${source}\n`, "typescript").symbols.find((sym) => sym.name === "C")?.trivial_body;
    expect(trait('({ className, ...props }) { return <div className={cn("a", className)} {...props} />; }')).toBe("hands_props_on");
    expect(trait("(props) { return <Inner {...props}><span>fixed</span>{props.children}</Inner>; }")).toBe("hands_props_on");
    // A condition, a default, a computed value, a callback written in place, or another statement decides something.
    expect(trait("({ on, ...props }) { return on ? <div {...props} /> : null; }")).toBeUndefined();
    expect(trait('({ size = "m", ...props }) { return <div data-size={size} {...props} />; }')).toBeUndefined();
    expect(trait("(props) { return <div title={props.a + props.b} />; }")).toBeUndefined();
    expect(trait("(props) { return <button onClick={() => props.go(1)} />; }")).toBeUndefined();
    expect(trait("(props) { const id = useId(); return <div id={id} {...props} />; }")).toBeUndefined();
  });
});
