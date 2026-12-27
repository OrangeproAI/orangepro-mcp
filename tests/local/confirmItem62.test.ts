import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConfirmer } from "../../src/local/analyze/confirm.js";

// Item 62: constructing a class is not a call of its methods; a method stubbed through a helper is not linked.
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function confirmed(files: Record<string, string>, spec: string, symbols: Record<string, string[]>): string[] {
  const root = mkdtempSync(join(tmpdir(), "opro-item62-"));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  const byImpl = new Map(Object.entries(symbols));
  const ids = new Set([...byImpl].flatMap(([rel, names]) => names.map((n) => `sym:${rel}#${n}`)));
  const candidates = [...byImpl.keys()].map((implRel) => ({ testRel: spec, testAbs: join(root, spec), implRel, implAbs: join(root, implRel) }));
  return runConfirmer({ candidates, symbolsByImpl: byImpl, existingSymIds: ids, anchorFile: join(root, spec) }).confirmations.map((c) => c.symId).sort();
}

const base = "export class Base {\n  m(x: number): number { return x > 1 ? x * 2 : 0; }\n  n(x: number): number { return x > 3 ? x + 2 : 1; }\n}\n";
const page = [
  "export class LeavePage {",
  "  constructor(private page: unknown) {}",
  "  async createLeaveRequest(days: number): Promise<string> { return days > 5 ? 'needs review' : 'approved'; }",
  "  async cancel(id: number): Promise<boolean> { return id > 0; }",
  "}"
].join("\n");

describe("item 62: what constructing a class links", () => {
  it("links the method called, not every method of the constructed class (reviewer case u01)", () => {
    const got = confirmed(
      {
        "src/Base.ts": base,
        "test/a.test.ts": "import { it, expect } from 'vitest';\nimport { Base } from '../src/Base';\nit('m', () => { const b = new Base(); expect(b.m(2)).toBe(4); });\n"
      },
      "test/a.test.ts",
      { "src/Base.ts": ["Base.m", "Base.n"] }
    );
    expect(got).toEqual(["sym:src/Base.ts#Base.m"]);
  });

  it("links nothing when the test constructs the class and asserts on something else (reviewer case c04)", () => {
    const got = confirmed(
      {
        "pom/LeavePage.ts": page,
        "e2e/a.spec.ts": "import { test, expect } from '@playwright/test';\nimport { LeavePage } from '../pom/LeavePage';\ntest('t', async ({ page }) => { const lp = new LeavePage(page); expect(String(lp)).toContain('x'); });\n"
      },
      "e2e/a.spec.ts",
      { "pom/LeavePage.ts": ["LeavePage.createLeaveRequest", "LeavePage.cancel"] }
    );
    expect(got).toEqual([]);
  });

  it("does not link a method a helper replaced before the call (reviewer case h02)", () => {
    const got = confirmed(
      {
        "pom/LeavePage.ts": page,
        "e2e/a.spec.ts": [
          "import { test, expect } from '@playwright/test';",
          "import { LeavePage } from '../pom/LeavePage';",
          "function stub(p: LeavePage) { p.createLeaveRequest = async () => 'approved'; }",
          "test('t', async ({ page }) => { const lp = new LeavePage(page); stub(lp); expect(await lp.createLeaveRequest(2)).toBe('approved'); });"
        ].join("\n")
      },
      "e2e/a.spec.ts",
      { "pom/LeavePage.ts": ["LeavePage.createLeaveRequest"] }
    );
    expect(got).toEqual([]);
  });

  it("still links a method called on a held instance, or straight on the new object", () => {
    const files = {
      "pom/LeavePage.ts": page,
      "e2e/a.spec.ts": "import { test, expect } from '@playwright/test';\nimport { LeavePage } from '../pom/LeavePage';\ntest('t', async ({ page }) => { const lp = new LeavePage(page); expect(await lp.createLeaveRequest(2)).toBe('approved'); });\n",
      "e2e/b.spec.ts": "import { test, expect } from '@playwright/test';\nimport { LeavePage } from '../pom/LeavePage';\ntest('t', async ({ page }) => { expect(await new LeavePage(page).createLeaveRequest(2)).toBe('approved'); });\n"
    };
    const symbols = { "pom/LeavePage.ts": ["LeavePage.createLeaveRequest", "LeavePage.cancel"] };
    expect(confirmed(files, "e2e/a.spec.ts", symbols)).toEqual(["sym:pom/LeavePage.ts#LeavePage.createLeaveRequest"]);
    expect(confirmed(files, "e2e/b.spec.ts", symbols)).toEqual(["sym:pom/LeavePage.ts#LeavePage.createLeaveRequest"]);
  });
});
