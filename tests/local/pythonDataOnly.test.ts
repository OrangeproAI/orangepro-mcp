import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { DATA_ONLY_CLASS_REASON } from "../../src/local/analyze/boilerplate.js";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";

// SC-04: a Python class whose body only declares data decides nothing. It stays in the graph, uncounted, with its
// reason. What the body does decides, never the base class; anything unclear keeps the class counted.
describe("SC-04: Python classes that only declare data are not counted", () => {
  let dir: string;
  // The CLI loads the parsers before analysis; without them the Python structure (and this rule) is not read.
  beforeAll(async () => { await preloadTreeSitter(["python"]); });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "opro-sc04-"));
    mkdirSync(join(dir, "src", "api"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const analyze = (lines: string[]) => {
    writeFileSync(join(dir, "src", "api", "errors.py"), lines.join("\n") + "\n");
    const g = analyzeRepo(dir);
    return (name: string) => g.nodes.find((n) => n.external_id === `sym:src/api/errors.py#${name}`);
  };

  it("leaves data-only classes uncounted, with the reason, whatever they inherit from", () => {
    const node = analyze([
      "from enum import Enum",
      "from dataclasses import dataclass",
      "class GenericException(Exception):",
      "    def __init__(self, message):",
      "        super().__init__(message.strip())",
      "class ClientError(GenericException):",
      "    \"\"\"A request the client got wrong.\"\"\"",
      "    code: int = 400",
      "class ItemDoesNotExist(ClientError):",
      "    code = 404",
      "class Status(str, Enum):",
      "    READY = 'ready'",
      "    DONE = 'done'",
      "class Limits:",
      "    sizes = (1, 2, -3)",
      "    name: str",
      "    ratio: float = 0.5",
      "    nothing = None",
      "class Marker:",
      "    pass",
      "class Bare:",
      "    ...",
      "@dataclass",
      "class Row:",
      "    key: str",
      "    count: int = 0"
    ]);
    for (const name of ["ClientError", "ItemDoesNotExist", "Status", "Limits", "Marker", "Bare", "Row"]) {
      const n = node(name);
      expect(n, name).toBeDefined();
      expect(n!.denominator_eligible, name).toBe(false);
      expect(n!.denominator_reason, name).toBe(DATA_ONLY_CLASS_REASON);
      expect(n!.properties.denominator_reason_code, name).toBe("data_only_class");
    }
  });

  it("keeps a class counted when its body does or might do something", () => {
    const counted = analyze([
      "from pydantic import BaseModel, Field, ConfigDict, field_validator",
      "def compute():",
      "    return 3",
      "class WithMethod:",
      "    code = 1",
      "    def describe(self):",
      "        return 'x'",
      "class CallField(BaseModel):",
      "    limit: int = Field(gt=0)",
      "class Configured(BaseModel):",
      "    model_config = ConfigDict(frozen=True)",
      "class Computed:",
      "    value = compute()",
      "class Expression:",
      "    value = 2 * 3",
      "class Nested:",
      "    class Config:",
      "        frozen = True",
      "class Validated(BaseModel):",
      "    name: str",
      "    @field_validator('name')",
      "    def check(cls, v):",
      "        return v",
      "def deco(c):",
      "    return c",
      "@deco",
      "class Decorated:",
      "    a: int = 1",
      "class Unpacked:",
      "    a, b = 1, 2",
      "class Attr:",
      "    x = compute",
      "class Lambda:",
      "    f = lambda v: v"
    ]);
    // None of these may take the data-only reason; whether each is counted is decided as before SC-04.
    for (const name of ["WithMethod", "CallField", "Configured", "Computed", "Expression", "Nested", "Validated", "Decorated", "Unpacked", "Attr", "Lambda"]) {
      const n = counted(name);
      expect(n, name).toBeDefined();
      expect(n!.denominator_reason, name).not.toBe(DATA_ONLY_CLASS_REASON);
      expect(n!.properties.denominator_reason_code, name).not.toBe("data_only_class");
    }
  });

  it("changes nothing for a class that has no data-only body and was counted before", () => {
    const node = analyze([
      "class Service:",
      "    def run(self, n):",
      "        return n + 1"
    ]);
    expect(node("Service")?.properties.denominator_reason_code).not.toBe("data_only_class");
  });

  it("review fixes: anything that runs code at class creation, or a header or decorator that adds behavior, keeps the class counted", () => {
    const node = analyze([
      "import dataclasses",
      "from dataclasses import dataclass",
      "from pydantic.dataclasses import dataclass as pdataclass",
      "from typing import Annotated",
      "from pydantic import BaseModel, Field",
      "def compute():",
      "    return 3",
      "class Registry(type):",
      "    def __new__(m, n, b, d):",
      "        return super().__new__(m, n, b, d)",
      "class FString(Exception):",
      "    msg = f\"{compute()}\"",
      "class FDoc:",
      "    f\"\"\"{compute()}\"\"\"",
      "class ConcatF:",
      "    msg = \"a\" f\"{compute()}\"",
      "class AnnotatedCall:",
      "    x: compute()",
      "class AnnotatedField(BaseModel):",
      "    x: Annotated[int, Field(gt=0)]",
      "class Meta(metaclass=Registry):",
      "    name = 'x'",
      "class Keyword(dict, register=True):",
      "    name = 'x'",
      "class CalledBase(dict(a=1).__class__):",
      "    name = 'x'",
      "@pdataclass",
      "class PydanticDc:",
      "    x: int = 1",
      "@dataclass(frozen=compute())",
      "class DcCall:",
      "    x: int = 1",
      "class Hashless:",
      "    __hash__ = None",
      "class Slots:",
      "    __slots__ = ('a',)",
      "class Twice:",
      "    def run(self):",
      "        return 1",
      "class Twice:",
      "    x = 1",
      "class AlsoFunc:",
      "    x = 1",
      "def AlsoFunc(n):",
      "    return n + 1"
    ]);
    for (const name of ["FString", "FDoc", "ConcatF", "AnnotatedCall", "AnnotatedField", "Meta", "Keyword", "CalledBase", "PydanticDc", "DcCall", "Hashless", "Slots", "Twice", "AlsoFunc"]) {
      const n = node(name);
      expect(n, name).toBeDefined();
      expect(n!.properties.denominator_reason_code, name).not.toBe("data_only_class");
    }
  });

  it("review fixes: plain shapes that only name types stay data-only", () => {
    const node = analyze([
      "import dataclasses",
      "from typing import Generic, TypeVar, Optional",
      "T = TypeVar('T')",
      "class Box(Generic[T]):",
      "    item: Optional[T] = None",
      "    label: 'str' = 'box'",
      "@dataclasses.dataclass(frozen=True, order=True)",
      "class Point:",
      "    x: int = 0",
      "    y: int = 0",
      "class Union1:",
      "    v: int | None = None"
    ]);
    for (const name of ["Box", "Point", "Union1"]) {
      expect(node(name)?.properties.denominator_reason_code, name).toBe("data_only_class");
    }
  });
});
