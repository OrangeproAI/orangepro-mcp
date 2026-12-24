import { describe, expect, it } from "vitest";
import { childHeapMb, runConfirmerIsolated } from "../../src/local/analyze/confirmIsolated.js";

// The static link check runs in its own process with a heap sized from the machine; out of memory, it retries with
// the compiler's own import rules, then is skipped and reported, never ending the whole run.
const input = { candidates: [{ testRel: "t.test.ts", testAbs: "/r/t.test.ts", implRel: "a.ts", implAbs: "/r/a.ts" }], symbolsByImpl: new Map([["a.ts", ["f"]]]), existingSymIds: new Set(["sym:a.ts#f"]), anchorFile: "/r/package.json", heapFraction: 0.85 };
const ok = { confirmations: [{ testRel: "t.test.ts", implRel: "a.ts", behaviorName: "f", symId: "sym:a.ts#f", reason: "r" }], associations: [], attempted: 1, capped_downgrades: 0, completed: 1, stopped: false };
const GB = 1024 ** 3;

describe("runConfirmerIsolated", () => {
  it("sizes the child's heap from the machine: half its memory, 4–16 GB", () => {
    expect(childHeapMb(8 * GB)).toBe(4096);
    expect(childHeapMb(26 * GB)).toBe(13312);
    expect(childHeapMb(64 * GB)).toBe(16384);
    expect(childHeapMb(2 * GB)).toBe(4096);
  });

  it("uses the child's answer when it fits, with the full import lookup and the sized heap", () => {
    const calls: Array<{ args: string[]; payload: any }> = [];
    const r = runConfirmerIsolated(input, { childScript: "/x/confirmChild.js", totalMemBytes: 26 * GB, spawn: (_c, args, stdin) => { calls.push({ args, payload: JSON.parse(stdin) }); return { status: 0, signal: null, stdout: JSON.stringify(ok), stderr: "", error: undefined }; } });
    expect(r.mode).toBe("child");
    expect(r.output).toEqual(ok);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["--max-old-space-size=13312", "/x/confirmChild.js"]);
    expect(calls[0]!.payload).toMatchObject({ importFallback: true, symbolsByImpl: [["a.ts", ["f"]]], existingSymIds: ["sym:a.ts#f"] });
  });

  it("out of memory with the full lookup: runs again with the compiler's own rules only", () => {
    const seen: boolean[] = [];
    const r = runConfirmerIsolated(input, { childScript: "/x/c.js", totalMemBytes: 8 * GB, spawn: (_c, _a, stdin) => { const p = JSON.parse(stdin); seen.push(p.importFallback); return p.importFallback ? { status: 134, signal: null, stdout: "", stderr: "FATAL ERROR: Reached heap limit", error: undefined } : { status: 0, signal: null, stdout: JSON.stringify(ok), stderr: "", error: undefined }; } });
    expect(seen).toEqual([true, false]);
    expect(r.mode).toBe("child_reduced_lookup");
    expect(r.output.confirmations).toHaveLength(1);
  });

  it("out of memory both ways, killed, or an unreadable answer: skipped and reported as stopped, never thrown", () => {
    const r = runConfirmerIsolated(input, { childScript: "/x/c.js", totalMemBytes: 8 * GB, spawn: () => ({ status: null, signal: "SIGABRT", stdout: "", stderr: "", error: undefined }) });
    expect(r.mode).toBe("skipped_memory");
    expect(r.output).toMatchObject({ confirmations: [], completed: 0, stopped: true });
    const garbled = runConfirmerIsolated(input, { childScript: "/x/c.js", totalMemBytes: 8 * GB, spawn: () => ({ status: 0, signal: null, stdout: "not json", stderr: "", error: undefined }) });
    expect(garbled.mode).toBe("skipped_memory");
  });

  it("from the TypeScript sources (no compiled child) it runs in this process, as before", () => {
    const r = runConfirmerIsolated({ ...input, candidates: [] }, { childScript: null });
    expect(r.mode).toBe("in_process");
    expect(r.output.completed).toBe(0);
  });

  it("ORANGEPRO_CONFIRM_HEAP_MB sets the child's heap", () => {
    process.env.ORANGEPRO_CONFIRM_HEAP_MB = "3072";
    try {
      let args: string[] = [];
      runConfirmerIsolated(input, { childScript: "/x/c.js", totalMemBytes: 26 * GB, spawn: (_c, a) => { args = a; return { status: 0, signal: null, stdout: JSON.stringify(ok), stderr: "", error: undefined }; } });
      expect(args[0]).toBe("--max-old-space-size=3072");
    } finally {
      delete process.env.ORANGEPRO_CONFIRM_HEAP_MB;
    }
  });
});
