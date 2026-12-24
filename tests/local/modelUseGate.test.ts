import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_USE_OFF_LINE, rememberModelUse } from "../../src/local/modelUse.js";
import { opAiFlows, opAiLinks, opAnalyze, opCompare, opGenerate, opInit, opStart } from "../../src/local/operations.js";

/**
 * M5: with a key and no answer, every place that calls a model sends nothing and says so.
 * The network is replaced by one that fails the test if anything is sent.
 */

const dirs: string[] = [];
const saved = process.env.ORANGEPRO_USER_CONFIG;
let sent: string[];
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "opro-gate-home-"));
  dirs.push(home);
  process.env.ORANGEPRO_USER_CONFIG = join(home, "config.json");
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    sent.push(String(url));
    throw new Error("the test's network refuses every request");
  }));
});
afterEach(() => {
  process.env.ORANGEPRO_USER_CONFIG = saved;
  vi.unstubAllGlobals();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "opro-gate-"));
  dirs.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", devDependencies: { vitest: "^3" } }));
  writeFileSync(join(root, "src", "price.ts"), "export function totalPrice(items: number[], d: number): number {\n  let s = 0;\n  for (const i of items) s += i;\n  return d > 0 ? s - s * d : s;\n}\n");
  return root;
}
const KEY = { OPENAI_API_KEY: "sk-test-gate" } as NodeJS.ProcessEnv;
const deps = (env: NodeJS.ProcessEnv) => ({ clock: () => "2026-12-21T00:00:00Z", env });

describe("model use is opt-in: a key with no answer sends nothing (M5)", () => {
  it("generate", async () => {
    const root = workspace();
    opInit(root, deps(KEY));
    opAnalyze(root, { source: root }, deps(KEY));
    const res = await opGenerate(root, { limit: 1 }, deps(KEY));
    expect(res.generated_tests).toEqual([]);
    expect(res.warnings).toContain(MODEL_USE_OFF_LINE);
    expect(sent).toEqual([]);
  });

  it("generate --compare (the judge)", async () => {
    const root = workspace();
    opInit(root, deps(KEY));
    opAnalyze(root, { source: root }, deps(KEY));
    const res = await opCompare(root, { limit: 1 }, deps(KEY));
    expect(res.warnings).toContain(MODEL_USE_OFF_LINE);
    expect(sent).toEqual([]);
  });

  it("ai-links and ai-flows refuse with the one line", async () => {
    const root = workspace();
    opInit(root, deps(KEY));
    opAnalyze(root, { source: root }, deps(KEY));
    await expect(opAiLinks(root, {}, deps(KEY))).rejects.toThrow(MODEL_USE_OFF_LINE);
    await expect(opAiFlows(root, {}, deps(KEY))).rejects.toThrow(MODEL_USE_OFF_LINE);
    expect(sent).toEqual([]);
  });

  it("start: AI links, flows and drafting are skipped with the one line, and the run finishes", async () => {
    const root = workspace();
    const res = await opStart(root, { source: root, fresh: true, proofLimit: 0 }, deps(KEY));
    expect(res.ai_links?.reason ?? (res as { aiLinks?: { reason?: string } }).aiLinks?.reason).toBe(MODEL_USE_OFF_LINE);
    expect(JSON.stringify(res)).toContain(MODEL_USE_OFF_LINE);
    expect(sent).toEqual([]);
  }, 120_000);

  it("a saved no, ORANGEPRO_MODEL_USE=deny and the call's own deny all send nothing; a saved yes does send", async () => {
    const root = workspace();
    opInit(root, deps(KEY));
    opAnalyze(root, { source: root }, deps(KEY));
    rememberModelUse("deny");
    await expect(opAiLinks(root, {}, deps(KEY))).rejects.toThrow(MODEL_USE_OFF_LINE);
    rememberModelUse("allow");
    await expect(opAiLinks(root, {}, deps({ ...KEY, ORANGEPRO_MODEL_USE: "deny" }))).rejects.toThrow(MODEL_USE_OFF_LINE);
    await expect(opAiLinks(root, { modelUse: "deny" }, deps(KEY))).rejects.toThrow(MODEL_USE_OFF_LINE);
    expect(sent).toEqual([]);
    // With the saved yes the request is built and sent (the test's network refuses it).
    const res = await opGenerate(root, { limit: 1 }, deps(KEY)).catch((e: unknown) => ({ warnings: [String(e)] }));
    expect(res.warnings ?? []).not.toContain(MODEL_USE_OFF_LINE);
    expect(sent.length).toBeGreaterThan(0);
  });
});
