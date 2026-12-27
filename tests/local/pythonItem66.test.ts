import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";

// Item 66(b): `obj.name = …` binds no local `name`, so a test still reaches the module's `name`.
const dirs: string[] = [];
beforeAll(async () => {
  await preloadTreeSitter(["python"]);
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function links(test: string): string[] {
  const root = mkdtempSync(join(tmpdir(), "opro-item66-"));
  dirs.push(root);
  const files: Record<string, string> = {
    "pyproject.toml": "[project]\nname = 'item66'\nversion = '0.0.0'\n",
    "src/__init__.py": "",
    "src/api/__init__.py": "",
    "src/api/routes.py": "async def register_build(request, use_case):\n    agent = await use_case.register_build(name=request.strip())\n    return {'id': agent.id if agent else None}\n",
    "tests/test_routes.py": test
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return analyzeRepo(root, { readContent: true })
    .edges.filter((e) => e.relationship_type === "TESTED_BY" && e.evidence_strength === "hard")
    .map((e) => `${e.from_external_id} -> ${e.to_external_id}`);
}

describe("item 66(b): an attribute assignment does not hide a function of the same name", () => {
  it("links a test that stubs a collaborator's attribute named like the function it calls", () => {
    const got = links([
      "from unittest.mock import AsyncMock, MagicMock",
      "from src.api.routes import register_build",
      "",
      "async def test_register():",
      "    use_case = MagicMock()",
      "    use_case.register_build = AsyncMock(return_value=MagicMock(id='a-1'))",
      "    result = await register_build(' x ', use_case)",
      "    assert result['id'] == 'a-1'"
    ].join("\n"));
    expect(got).toContain("sym:src/api/routes.py#register_build -> test:tests/test_routes.py");
  });

  it("still links nothing when the test rebinds the name itself", () => {
    const got = links([
      "from unittest.mock import AsyncMock",
      "from src.api.routes import register_build",
      "",
      "async def test_register():",
      "    register_build = AsyncMock(return_value={'id': 'a-1'})",
      "    result = await register_build(' x ', None)",
      "    assert result['id'] == 'a-1'"
    ].join("\n"));
    expect(got).toEqual([]);
  });

  it("`except mod.Error as exc` binds only exc: a call through mod in the try body still links", () => {
    const got = links([
      "from src.api import routes",
      "",
      "async def test_register():",
      "    try:",
      "        result = await routes.register_build(' x ', None)",
      "    except routes.SomethingWrong as exc:",
      "        raise AssertionError(exc)",
      "    assert result['id'] is None"
    ].join("\n"));
    expect(got).toContain("sym:src/api/routes.py#register_build -> test:tests/test_routes.py");
  });
});
