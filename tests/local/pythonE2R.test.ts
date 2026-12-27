import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";

// E2R (items 69–71): empty-path routes, calls through an annotated parameter, `from pkg import mod` calls.
const dirs: string[] = [];
beforeAll(async () => {
  await preloadTreeSitter(["python"]);
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "opro-python-e2r-"));
  dirs.push(root);
  writeFileSync(join(root, "pyproject.toml"), "[project]\nname = 'e2r-fixture'\nversion = '0.0.0'\n");
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const calls = (root: string): string[] =>
  analyzeRepo(root, { readContent: true })
    .edges.filter((e) => e.relationship_type === "CALLS")
    .map((e) => `${e.from_external_id} -> ${e.to_external_id}`)
    .sort();

describe("item 69: a route declared at its router's prefix", () => {
  it("records @router.get(\"\") as the prefix itself, beside a normal route", () => {
    const root = repo({
      "src/api/routes/agents.py": [
        "from fastapi import APIRouter",
        "router = APIRouter(prefix='/agents')",
        "@router.get(",
        "    \"\",",
        "    summary='List',",
        ")",
        "def list_agents():",
        "    return []",
        "@router.post('')",
        "def create_agent():",
        "    return 1",
        "@router.get('/{agent_id}')",
        "def get_agent(agent_id: str):",
        "    return agent_id"
      ].join("\n")
    });
    const titles = analyzeRepo(root, { readContent: true }).nodes.filter((n) => n.kind === "Endpoint").map((n) => n.title).sort();
    expect(titles).toEqual(["GET /agents", "GET /agents/{agent_id}", "POST /agents"]);
  });

  it("still refuses f-strings and bytes as route paths", () => {
    const root = repo({
      "src/api/routes.py": [
        "from fastapi import APIRouter",
        "router = APIRouter()",
        "BASE = 'x'",
        "@router.get(f'/{BASE}')",
        "def a():",
        "    return 1",
        "@router.get(f'')",
        "def b():",
        "    return 2",
        "@router.get(b'')",
        "def c():",
        "    return 3"
      ].join("\n")
    });
    expect(analyzeRepo(root, { readContent: true }).nodes.filter((n) => n.kind === "Endpoint")).toEqual([]);
  });
});

describe("item 71: from pkg import mod, then mod.f()", () => {
  it("links to the module file's function, as `import pkg.mod as mod` does", () => {
    const root = repo({
      "src/services/__init__.py": "",
      "src/services/bridge.py": ["def read_app_id(token):", "    return token.split('-')[0]"].join("\n"),
      "src/api/keys.py": [
        "from src.services import bridge",
        "def check(token):",
        "    return bridge.read_app_id(token) == 'A'"
      ].join("\n")
    });
    expect(calls(root)).toContain("sym:src/api/keys.py#check -> sym:src/services/bridge.py#read_app_id");
  });

  it("does not take a name defined in the package for its submodule", () => {
    const root = repo({
      "src/services/__init__.py": ["class bridge:", "    @staticmethod", "    def read_app_id(token):", "        return 'P'"].join("\n"),
      "src/services/bridge.py": ["def read_app_id(token):", "    return token"].join("\n"),
      "src/api/keys.py": ["from src.services import bridge", "def check(token):", "    return bridge.read_app_id(token)"].join("\n")
    });
    expect(calls(root)).not.toContain("sym:src/api/keys.py#check -> sym:src/services/bridge.py#read_app_id");
  });
});

describe("item 70: a call on an annotated parameter", () => {
  const useCase = [
    "from typing import Annotated",
    "from fastapi import Depends",
    "class KeysUseCase:",
    "    def create(self, name):",
    "        return {'name': name.strip()}",
    "    def describe(self):",
    "        '''Overridden by each store.'''",
    "        raise NotImplementedError",
    "DKeysUseCase = Annotated[KeysUseCase, Depends(KeysUseCase)]"
  ].join("\n");

  it("links through a direct annotation and through an Annotated alias imported from another file", () => {
    const root = repo({
      "src/use_cases/keys.py": useCase,
      "src/api/routes.py": [
        "from src.use_cases.keys import DKeysUseCase, KeysUseCase",
        "def create_key(name: str, use_case: DKeysUseCase):",
        "    return use_case.create(name)",
        "def create_plain(name: str, use_case: KeysUseCase):",
        "    return use_case.create(name)"
      ].join("\n")
    });
    const got = calls(root);
    expect(got).toContain("sym:src/api/routes.py#create_key -> sym:src/use_cases/keys.py#KeysUseCase.create");
    expect(got).toContain("sym:src/api/routes.py#create_plain -> sym:src/use_cases/keys.py#KeysUseCase.create");
  });

  it("makes no edge to an abstract or empty method, nor for a rebound parameter or an unknown type", () => {
    const root = repo({
      "src/use_cases/keys.py": useCase,
      "src/api/routes.py": [
        "from src.use_cases.keys import KeysUseCase",
        "def describe(use_case: KeysUseCase):",
        "    return use_case.describe()",
        "def rebound(use_case: KeysUseCase):",
        "    use_case = make_other()",
        "    return use_case.create('x')",
        "def unknown(use_case: Optional[KeysUseCase]):",
        "    return use_case.create('x')",
        "def external(client: SomeClient):",
        "    return client.create('x')"
      ].join("\n")
    });
    const got = calls(root).filter((c) => c.includes("KeysUseCase."));
    expect(got).toEqual([]);
  });

  it("follows one repository base class, and refuses two", () => {
    const root = repo({
      "src/base.py": ["class Base:", "    def save(self, row):", "        return dict(row, saved=True)"].join("\n"),
      "src/other.py": ["class Other:", "    def save(self, row):", "        return row"].join("\n"),
      "src/repo.py": [
        "from src.base import Base",
        "from src.other import Other",
        "class Single(Base):",
        "    pass",
        "class Both(Base, Other):",
        "    pass"
      ].join("\n"),
      "src/service.py": [
        "from src.repo import Single, Both",
        "def one(r: Single):",
        "    return r.save({})",
        "def two(r: Both):",
        "    return r.save({})"
      ].join("\n")
    });
    const got = calls(root);
    expect(got).toContain("sym:src/service.py#one -> sym:src/base.py#Base.save");
    expect(got.filter((c) => c.startsWith("sym:src/service.py#two"))).toEqual([]);
  });

  it("leaves self calls as they were", () => {
    const root = repo({
      "src/svc.py": [
        "class Svc:",
        "    def a(self):",
        "        return 1",
        "    def b(self: 'Svc'):",
        "        return self.a() + 1"
      ].join("\n")
    });
    expect(calls(root)).toContain("sym:src/svc.py#Svc.b -> sym:src/svc.py#Svc.a");
  });
});

describe("E2R amendment 2: a pass-through method reached from a route is not counted", () => {
  it("leaves return [await] self.<attr>.<m>(own args) uncounted, and counts one that adds a value", () => {
    const root = repo({
      "src/api/routes/schedules.py": [
        "from fastapi import APIRouter",
        "from src.use_cases.plans import PlansUseCase",
        "router = APIRouter(prefix='/schedules')",
        "@router.post('/{schedule_id}/pause')",
        "async def pause(schedule_id: str, note: str, use_case: PlansUseCase):",
        "    await use_case.halt_plan(schedule_id, note=note)",
        "    return await use_case.close_out(schedule_id)"
      ].join("\n"),
      "src/use_cases/plans.py": [
        "class PlansUseCase:",
        "    def __init__(self, service):",
        "        self.service = service",
        "    async def halt_plan(self, schedule_id, note=None):",
        '        """Pause it."""',
        "        return await self.service.halt_plan(schedule_id, note=note)",
        "    async def close_out(self, schedule_id):",
        "        return await self.service.transition(schedule_id, 'closed')"
      ].join("\n")
    });
    const nodes = analyzeRepo(root, { readContent: true }).nodes;
    const pause = nodes.find((n) => n.external_id === "sym:src/use_cases/plans.py#PlansUseCase.halt_plan");
    const complete = nodes.find((n) => n.external_id === "sym:src/use_cases/plans.py#PlansUseCase.close_out");
    expect(pause?.denominator_eligible).toBe(false);
    expect(pause?.properties.denominator_reason_code).toBe("pass_through");
    expect(complete?.denominator_eligible).toBe(true);
  });
});
