import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/local/analyze/analyzer.js";
import { ClassPairing } from "../../src/local/analyze/classPairs.js";
import { resolveSpecifier, runConfirmer } from "../../src/local/analyze/confirm.js";
import { resetExportIndexCache } from "../../src/local/resolve/exportIndex.js";
import { resetResolverCaches } from "../../src/local/resolve/resolver.js";

// J4 item 33: a test reaches a page object through a test fixture (`base.extend<T>(…)` and a
// destructured callback parameter), and calls a method the page object inherits.

const dirs: string[] = [];
beforeEach(() => {
  resetResolverCaches();
  resetExportIndexCache();
});
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "opro-fixture-links-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const lines = (...l: string[]): string => l.join("\n") + "\n";

const BASE_PAGE = lines(
  "import { Page } from '@playwright/test';",
  "export class BasePage {",
  "  constructor(protected page: Page) {}",
  "  async goto(path: string): Promise<void> {",
  "    await this.page.goto(path.startsWith('/') ? path : '/' + path);",
  "  }",
  "  async getCurrentUrl(): Promise<string> {",
  "    const url = this.page.url();",
  "    return url.includes('?') ? url.split('?')[0] : url;",
  "  }",
  "}"
);
const LEAVE_PAGE = lines(
  "import { Page } from '@playwright/test';",
  "import { BasePage } from './BasePage';",
  "export class LeavePage extends BasePage {",
  "  constructor(page: Page) { super(page); }",
  "  async createLeaveRequest(days: number): Promise<string> {",
  "    if (days <= 0) throw new Error('days must be positive');",
  "    return days > 5 ? 'needs review' : 'approved';",
  "  }",
  "}"
);
const FIXTURES = lines(
  "import { test as base } from '@playwright/test';",
  "import { LeavePage } from '../pom/LeavePage';",
  "type Fixtures = {",
  "  leavePage: LeavePage;",
  "  otherLeave: LeavePage | null;",
  "  isDocker: boolean;",
  "};",
  "export const test = base.extend<Fixtures>({",
  "  leavePage: async ({ page }, use) => { await use(new LeavePage(page)); },",
  "  otherLeave: async ({ page }, use) => { await use(new LeavePage(page)); },",
  "  isDocker: async ({}, use) => { await use(false); },",
  "});",
  "export { expect } from '@playwright/test';"
);
const SYMBOLS = new Map<string, string[]>([
  ["pom/BasePage.ts", ["BasePage.goto", "BasePage.getCurrentUrl"]],
  ["pom/LeavePage.ts", ["LeavePage.createLeaveRequest"]]
]);
const SYM_IDS = new Set([...SYMBOLS].flatMap(([rel, names]) => names.map((n) => `sym:${rel}#${n}`)));

/** Run the confirmer for one spec against both page-object files; returns "kind:symId" strings. */
function links(files: Record<string, string>, spec = "e2e/leave.spec.ts", symbols = SYMBOLS): string[] {
  const dir = repo({ "pom/BasePage.ts": BASE_PAGE, "pom/LeavePage.ts": LEAVE_PAGE, "helpers/fixtures.ts": FIXTURES, ...files });
  const candidates = [...symbols.keys()].map((implRel) => ({
    testRel: spec,
    testAbs: join(dir, spec),
    implRel,
    implAbs: join(dir, implRel)
  }));
  const out = runConfirmer({ candidates, symbolsByImpl: symbols, existingSymIds: SYM_IDS, anchorFile: join(dir, spec) });
  return [
    ...out.confirmations.map((c) => `confirmed:${c.symId}`),
    ...out.associations.map((c) => `associated:${c.symId}`)
  ].sort();
}

const FIXTURE_IMPORT = "import { test, expect } from '../helpers/fixtures';";

describe("links through test fixtures and inherited methods", () => {
  it("links a fixture parameter's own method", () => {
    const got = links({
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('applies leave', async ({ leavePage }) => {",
        "  expect(await leavePage.createLeaveRequest(2)).toBe('approved');",
        "});"
      )
    });
    expect(got).toEqual(["confirmed:sym:pom/LeavePage.ts#LeavePage.createLeaveRequest"]);
  });

  it("links an inherited method through a fixture to the base class that declares it", () => {
    const got = links({
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test.describe('leave', () => {",
        "  test('url', async ({ leavePage: lp }) => {",
        "    await lp.goto('/leave');",
        "    expect(await lp.getCurrentUrl()).toContain('/leave');",
        "  });",
        "});"
      )
    });
    // goto is confirmed by the existing rule: a later assertion that calls the same receiver.
    expect(got).toEqual([
      "confirmed:sym:pom/BasePage.ts#BasePage.getCurrentUrl",
      "confirmed:sym:pom/BasePage.ts#BasePage.goto"
    ]);
  });

  it("links an inherited method through `new X()` to the base class that declares it", () => {
    const got = links({
      "e2e/leave.spec.ts": lines(
        "import { test, expect } from '@playwright/test';",
        "import { LeavePage } from '../pom/LeavePage';",
        "test('url', async ({ page }) => {",
        "  const leave = new LeavePage(page);",
        "  expect(await leave.getCurrentUrl()).toContain('/leave');",
        "  expect(await leave.createLeaveRequest(1)).toBe('approved');",
        "});"
      )
    });
    expect(got).toEqual([
      "confirmed:sym:pom/BasePage.ts#BasePage.getCurrentUrl",
      "confirmed:sym:pom/LeavePage.ts#LeavePage.createLeaveRequest"
    ]);
  });

  it("links a base class in the same file as the class the test constructs", () => {
    const symbols = new Map([["src/shapes.ts", ["Shape.describe"]]]);
    const dir = repo({
      "src/shapes.ts": lines(
        "export class Shape {",
        "  describe(): string { return this.constructor.name.length > 0 ? 'shape' : 'none'; }",
        "}",
        "export class Square extends Shape {",
        "  constructor(private side: number) { super(); }",
        "  area(): number { return this.side > 0 ? this.side * this.side : 0; }",
        "}"
      ),
      "test/shapes.test.ts": lines(
        "import { it, expect } from 'vitest';",
        "import { Square } from '../src/shapes';",
        "it('describes', () => {",
        "  const s = new Square(2);",
        "  expect(s.describe()).toBe('shape');",
        "});"
      )
    });
    const out = runConfirmer({
      candidates: [{ testRel: "test/shapes.test.ts", testAbs: join(dir, "test/shapes.test.ts"), implRel: "src/shapes.ts", implAbs: join(dir, "src/shapes.ts") }],
      symbolsByImpl: symbols,
      existingSymIds: new Set(["sym:src/shapes.ts#Shape.describe"]),
      anchorFile: join(dir, "test/shapes.test.ts")
    });
    expect(out.confirmations.map((c) => c.symId)).toEqual(["sym:src/shapes.ts#Shape.describe"]);
    expect(out.associations).toEqual([]);
  });

  it("links nothing for a fixture key whose type is not a plain class name", () => {
    const got = links({
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('other', async ({ otherLeave }) => {",
        "  expect(await otherLeave!.getCurrentUrl()).toContain('/leave');",
        "  expect(await otherLeave!.createLeaveRequest(2)).toBe('approved');",
        "});"
      )
    });
    expect(got).toEqual([]);
  });

  it("links nothing when the fixture map is a mapped type", () => {
    const got = links({
      "helpers/fixtures.ts": lines(
        "import { test as base } from '@playwright/test';",
        "import { LeavePage } from '../pom/LeavePage';",
        "type Fixtures = { [K in 'leavePage']: LeavePage };",
        "export const test = base.extend<Fixtures>({",
        "  leavePage: async ({ page }, use) => { await use(new LeavePage(page)); },",
        "});",
        "export { expect } from '@playwright/test';"
      ),
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('url', async ({ leavePage }) => {",
        "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
        "});"
      )
    });
    expect(got).toEqual([]);
  });

  it("links nothing when the fixture hands the test something other than a new instance", () => {
    const got = links({
      "helpers/fixtures.ts": lines(
        "import { test as base } from '@playwright/test';",
        "import { LeavePage } from '../pom/LeavePage';",
        "export const test = base.extend<{ leavePage: LeavePage }>({",
        "  leavePage: async ({ page }, use) => {",
        "    const p = new LeavePage(page);",
        "    p.getCurrentUrl = async () => '/leave';",
        "    await use(p);",
        "  },",
        "});",
        "export { expect } from '@playwright/test';"
      ),
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('url', async ({ leavePage }) => {",
        "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
        "});"
      )
    });
    expect(got).toEqual([]);
  });

  it("links nothing for a method no class in the chain declares", () => {
    const got = links({
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('missing', async ({ leavePage }) => {",
        "  expect(await (leavePage as any).approveAll()).toBe(true);",
        "  expect(await leavePage.reject()).toBe(true);",
        "});"
      )
    });
    expect(got).toEqual([]);
  });

  it("links the overriding class, never the base, when a subclass overrides the method", () => {
    const got = links({
      "pom/LeavePage.ts": lines(
        "import { Page } from '@playwright/test';",
        "import { BasePage } from './BasePage';",
        "export class LeavePage extends BasePage {",
        "  constructor(page: Page) { super(page); }",
        "  async getCurrentUrl(): Promise<string> { return '/leave'; }",
        "  async createLeaveRequest(days: number): Promise<string> { return days > 5 ? 'needs review' : 'approved'; }",
        "}"
      ),
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('url', async ({ leavePage }) => {",
        "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
        "});"
      )
    });
    expect(got).toEqual([]);
  });

  it("links nothing for a test that imports the fixture module but never calls the method", () => {
    const got = links({
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('nothing', async ({ leavePage }) => {",
        "  expect(leavePage).toBeTruthy();",
        "});"
      )
    });
    expect(got).toEqual([]);
  });

  it("links nothing when the test overrides the fixture, spies on the method, mocks the subclass or skips the test", () => {
    const spec = (...body: string[]) => ({ "e2e/leave.spec.ts": lines(FIXTURE_IMPORT, ...body) });
    expect(
      links(
        spec(
          "test.use({ leavePage: async ({}, use) => use({ getCurrentUrl: async () => '/leave' } as any) } as any);",
          "test('url', async ({ leavePage }) => {",
          "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
          "});"
        )
      )
    ).toEqual([]);
    expect(
      links(
        spec(
          "test('url', async ({ leavePage }) => {",
          "  vi.spyOn(leavePage, 'getCurrentUrl');",
          "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
          "});"
        )
      )
    ).toEqual([]);
    expect(
      links({
        "e2e/leave.spec.ts": lines(
          "import { test, expect, vi } from 'vitest';",
          "import { LeavePage } from '../pom/LeavePage';",
          "vi.mock('../pom/LeavePage');",
          "test('url', async () => {",
          "  const leave = new LeavePage({} as any);",
          "  expect(await leave.getCurrentUrl()).toContain('/leave');",
          "});"
        )
      })
    ).toEqual([]);
    expect(
      links(
        spec(
          "test.skip('url', async ({ leavePage }) => {",
          "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
          "});"
        )
      )
    ).toEqual([]);
  });

  it("still links a `new X()` call to X's own method exactly as before", () => {
    const got = links(
      {
        "e2e/leave.spec.ts": lines(
          "import { test, expect } from '@playwright/test';",
          "import { LeavePage } from '../pom/LeavePage';",
          "test('applies', async ({ page }) => {",
          "  const leave = new LeavePage(page);",
          "  expect(await leave.createLeaveRequest(2)).toBe('approved');",
          "});"
        )
      },
      "e2e/leave.spec.ts",
      new Map([["pom/LeavePage.ts", ["LeavePage.createLeaveRequest"]]])
    );
    expect(got).toEqual(["confirmed:sym:pom/LeavePage.ts#LeavePage.createLeaveRequest"]);
  });
});

const URL_SPEC = lines(
  FIXTURE_IMPORT,
  "test('url', async ({ leavePage }) => {",
  "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
  "});"
);
const NEW_URL_SPEC = lines(
  "import { test, expect } from '@playwright/test';",
  "import { LeavePage } from '../pom/LeavePage';",
  "test('url', async ({ page }) => {",
  "  const lp = new LeavePage(page);",
  "  expect(await lp.getCurrentUrl()).toContain('/leave');",
  "});"
);
const leaveWith = (...extra: string[]): string =>
  lines(
    "import { Page } from '@playwright/test';",
    "import { BasePage } from './BasePage';",
    "export class LeavePage extends BasePage {",
    ...extra.filter((l) => l.startsWith("  ")),
    "  async createLeaveRequest(days: number): Promise<string> { return days > 5 ? 'needs review' : 'approved'; }",
    "}",
    ...extra.filter((l) => !l.startsWith("  "))
  );

describe("review of item 33: a replaced or unclear method links nothing", () => {
  it("c02: a subclass constructor that assigns this.<method>", () => {
    const leave = leaveWith("  constructor(page: Page) {", "    super(page);", "    this.getCurrentUrl = async () => 'https://x/leave';", "  }");
    expect(links({ "pom/LeavePage.ts": leave, "e2e/leave.spec.ts": URL_SPEC })).toEqual([]);
  });

  it("c01: a prototype assignment in the subclass's file", () => {
    const leave = leaveWith("  constructor(page: Page) { super(page); }", "LeavePage.prototype.getCurrentUrl = async function (): Promise<string> { return 'https://x/leave'; };");
    expect(links({ "pom/LeavePage.ts": leave, "e2e/leave.spec.ts": URL_SPEC })).toEqual([]);
  });

  it("c03: Object.defineProperty on the subclass's prototype", () => {
    const leave = leaveWith("  constructor(page: Page) { super(page); }", "Object.defineProperty(LeavePage.prototype, 'getCurrentUrl', { value: async () => 'https://x/leave' });");
    expect(links({ "pom/LeavePage.ts": leave, "e2e/leave.spec.ts": URL_SPEC })).toEqual([]);
  });

  it("c04: a prototype assignment in the subclass's file, reached through new X()", () => {
    const leave = leaveWith("  constructor(page: Page) { super(page); }", "LeavePage.prototype.getCurrentUrl = async function (): Promise<string> { return 'https://x/leave'; };");
    // Only the base class's symbols: constructing LeavePage confirms its own members by an older rule.
    const baseOnly = new Map([["pom/BasePage.ts", ["BasePage.goto", "BasePage.getCurrentUrl"]]]);
    expect(links({ "pom/LeavePage.ts": leave, "e2e/leave.spec.ts": NEW_URL_SPEC }, "e2e/leave.spec.ts", baseOnly)).toEqual([]);
  });

  it("y01: a circular extends", () => {
    const dir = repo({
      "src/A.ts": "import { B } from './B';\nexport class A extends B { m(x: number): number { return x > 1 ? 2 : 3; } }\n",
      "src/B.ts": "import { A } from './A';\nexport class B extends A { n(x: number): number { return x > 1 ? 4 : 5; } }\n",
      "test/a.test.ts": "import { it, expect } from 'vitest';\nimport { B } from '../src/B';\nit('cyc', () => { const b = new B(); expect(b.m(2)).toBe(2); });\n"
    });
    const out = runConfirmer({
      candidates: [{ testRel: "test/a.test.ts", testAbs: join(dir, "test/a.test.ts"), implRel: "src/A.ts", implAbs: join(dir, "src/A.ts") }],
      symbolsByImpl: new Map([["src/A.ts", ["A.m"]]]),
      existingSymIds: new Set(["sym:src/A.ts#A.m"]),
      anchorFile: join(dir, "test/a.test.ts")
    });
    expect([...out.confirmations, ...out.associations]).toEqual([]);
  });

  it("j01: plain JavaScript, a subclass constructor that assigns this.<method>, end to end", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "j01", version: "1.0.0", type: "module", devDependencies: { vitest: "1.0.0" } }),
      "src/base.js": "export class Store {\n  total(items) { return items.reduce((a, b) => a + b, 0) > 10 ? 'big' : 'small'; }\n}\n",
      "src/cached.js": "import { Store } from './base.js';\nexport class CachedStore extends Store {\n  constructor() {\n    super();\n    this.total = (items) => 'small';\n  }\n}\n",
      "test/a.test.js": "import { it, expect } from 'vitest';\nimport { CachedStore } from '../src/cached.js';\nit('total', () => {\n  const s = new CachedStore();\n  expect(s.total([1, 2])).toBe('small');\n});\n"
    });
    const frag = analyzeRepo(dir, { readContent: true });
    const toStore = frag.edges.filter(
      (e) => (e.relationship_type === "TESTED_BY" || e.relationship_type === "COVERS") && [e.from_external_id, e.to_external_id].includes("sym:src/base.js#Store.total")
    );
    expect(toStore).toEqual([]);
  }, 60_000);
});

describe("review of item 33: a fixture module that changes instances binds nothing", () => {
  it("c07: an auto fixture that patches a prototype", () => {
    const fixtures = lines(
      "import { test as base } from '@playwright/test';",
      "import { LeavePage } from '../pom/LeavePage';",
      "import { BasePage } from '../pom/BasePage';",
      "type Fixtures = { leavePage: LeavePage; stub: void };",
      "export const test = base.extend<Fixtures>({",
      "  stub: [async ({}, use) => { BasePage.prototype.getCurrentUrl = async () => 'https://x/leave'; await use(); }, { auto: true }],",
      "  leavePage: async ({ page }, use) => { await use(new LeavePage(page)); },",
      "});",
      "export { expect } from '@playwright/test';"
    );
    expect(links({ "helpers/fixtures.ts": fixtures, "e2e/leave.spec.ts": URL_SPEC })).toEqual([]);
  });

  it("c07c: a beforeEach hook in the fixture module that stubs the instance", () => {
    const fixtures = lines(
      "import { test as base } from '@playwright/test';",
      "import { LeavePage } from '../pom/LeavePage';",
      "type Fixtures = { leavePage: LeavePage };",
      "function stub(p: LeavePage) { p.getCurrentUrl = async () => 'https://x/leave'; }",
      "export const test = base.extend<Fixtures>({",
      "  leavePage: async ({ page }, use) => {",
      "    const lp = new LeavePage(page);",
      "    await use(lp);",
      "  },",
      "});",
      "test.beforeEach(async ({ leavePage }) => { stub(leavePage); });",
      "export { expect } from '@playwright/test';"
    );
    expect(links({ "helpers/fixtures.ts": fixtures, "e2e/leave.spec.ts": URL_SPEC })).toEqual([]);
  });

  it("c07d: test.use in the fixture module itself", () => {
    const fixtures = lines(
      "import { test as base } from '@playwright/test';",
      "import { LeavePage } from '../pom/LeavePage';",
      "type Fixtures = { leavePage: LeavePage };",
      "export const test = base.extend<Fixtures>({",
      "  leavePage: async ({ page }, use) => {",
      "    await use(new LeavePage(page));",
      "  },",
      "});",
      "test.use({ leavePage: async ({}, use) => { await use({ getCurrentUrl: async () => 'https://x/leave' } as any); } });",
      "export { expect } from '@playwright/test';"
    );
    expect(links({ "helpers/fixtures.ts": fixtures, "e2e/leave.spec.ts": URL_SPEC })).toEqual([]);
  });
});

describe("review of item 33: test.fixme does not run", () => {
  it("k02a: through a fixture", () => {
    const spec = lines(
      FIXTURE_IMPORT,
      "test.fixme('x', async ({ leavePage }) => {",
      "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
      "});"
    );
    expect(links({ "e2e/leave.spec.ts": spec })).toEqual([]);
  });

  it("k02d: through new X()", () => {
    const spec = lines(
      "import { test, expect } from '@playwright/test';",
      "import { LeavePage } from '../pom/LeavePage';",
      "test.fixme('x', async ({ page }) => {",
      "  const lp = new LeavePage(page);",
      "  expect(await lp.createLeaveRequest(2)).toBe('approved');",
      "});"
    );
    expect(links({ "e2e/leave.spec.ts": spec })).toEqual([]);
  });
});

describe("pairing a test with the classes it reaches", () => {
  it("pairs a fixture module with its classes and their bases, and a class with its base", () => {
    const dir = repo({ "pom/BasePage.ts": BASE_PAGE, "pom/LeavePage.ts": LEAVE_PAGE, "helpers/fixtures.ts": FIXTURES });
    const pairing = new ClassPairing((spec, from) => resolveSpecifier(spec, from, dir, new Map()), (abs) => [abs]);
    expect(pairing.relatedFiles(join(dir, "helpers/fixtures.ts"))).toEqual([join(dir, "pom/BasePage.ts"), join(dir, "pom/LeavePage.ts")]);
    expect(pairing.relatedFiles(join(dir, "pom/LeavePage.ts"))).toEqual([join(dir, "pom/BasePage.ts")]);
    expect(pairing.relatedFiles(join(dir, "pom/BasePage.ts"))).toEqual([]);
  });

  it("gives the analysis hard links from a spec that only imports the fixture module", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "e2e-demo", version: "1.0.0", devDependencies: { "@playwright/test": "1.50.0" } }),
      "pom/BasePage.ts": BASE_PAGE,
      "pom/LeavePage.ts": LEAVE_PAGE,
      "helpers/fixtures.ts": FIXTURES,
      "e2e/leave.spec.ts": lines(
        FIXTURE_IMPORT,
        "test('url', async ({ leavePage }) => {",
        "  expect(await leavePage.getCurrentUrl()).toContain('/leave');",
        "  expect(await leavePage.createLeaveRequest(2)).toBe('approved');",
        "});"
      )
    });
    const frag = analyzeRepo(dir, { readContent: true });
    const hard = frag.edges
      .filter((e) => e.relationship_type === "TESTED_BY" && e.evidence_strength === "hard")
      .map((e) => `${e.from_external_id} <- ${e.to_external_id}`)
      .sort();
    expect(hard).toContain("sym:pom/BasePage.ts#BasePage.getCurrentUrl <- test:e2e/leave.spec.ts");
    expect(hard).toContain("sym:pom/LeavePage.ts#LeavePage.createLeaveRequest <- test:e2e/leave.spec.ts");
    expect(hard.some((h) => h.startsWith("sym:pom/BasePage.ts#BasePage.goto"))).toBe(false);
  }, 60_000);
});
