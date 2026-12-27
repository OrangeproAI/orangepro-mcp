import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";

// Item 65: a Go type declaration declares a shape; its methods carry the behaviour.
const dirs: string[] = [];
beforeAll(async () => {
  await preloadTreeSitter(["go"]);
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("keeps Go types in the graph, uncounted with a reason, and still counts their methods", () => {
  const root = mkdtempSync(join(tmpdir(), "opro-go-types-"));
  dirs.push(root);
  const files: Record<string, string> = {
    "go.mod": "module example.com/svc\n\ngo 1.22\n",
    "internal/service/service.go": [
      "package service",
      "",
      "type Config struct {",
      "\tLimit int",
      "}",
      "",
      "type Store interface {",
      "\tSave(id string) error",
      "}",
      "",
      "type ID = string",
      "",
      "type Service struct {",
      "\tcfg Config",
      "}",
      "",
      "func (s *Service) Allow(n int) bool {",
      "\treturn n <= s.cfg.Limit",
      "}",
      "",
      "func NewService(cfg Config) *Service {",
      "\tif cfg.Limit <= 0 {",
      "\t\tcfg.Limit = 10",
      "\t}",
      "\treturn &Service{cfg: cfg}",
      "}"
    ].join("\n")
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  const nodes = analyzeRepo(root, { readContent: true }).nodes.filter((n) => n.kind === "CodeSymbol" && n.external_id.startsWith("sym:internal/service/service.go#"));
  const byName = new Map(nodes.map((n) => [n.external_id.split("#")[1], n]));
  for (const type of ["Config", "Store", "Service"]) {
    expect(byName.get(type)?.denominator_eligible, type).toBe(false);
    expect(byName.get(type)?.properties.denominator_reason_code, type).toBe("type_declaration");
  }
  expect(byName.get("Service.Allow")?.denominator_eligible).toBe(true);
});

describe("other languages' classes are unchanged by item 65", () => {
  it("leaves a Python class that computes counted", async () => {
    await preloadTreeSitter(["python"]);
    const root = mkdtempSync(join(tmpdir(), "opro-go-types-py-"));
    dirs.push(root);
    mkdirSync(join(root, "src/api"), { recursive: true });
    writeFileSync(join(root, "src/api/service.py"), "class PaymentService:\n    def charge(self, amount):\n        return amount * 2 if amount > 0 else 0\n");
    const node = analyzeRepo(root, { readContent: true }).nodes.find((n) => n.external_id === "sym:src/api/service.py#PaymentService");
    expect(node?.properties.denominator_reason_code).not.toBe("type_declaration");
  });
});
