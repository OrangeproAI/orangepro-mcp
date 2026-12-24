import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { opAnalyze, opInit, opStatus, opUpdate } from "../../src/local/operations.js";
import { loadGraph, workspacePaths } from "../../src/local/workspace.js";

// J4 item 15 (owner yes, 11 Dec 2026): when OrangePro runs from a workspace other than the scanned folder,
// the workspace's own .orangeproignore applies to the scan, as the scanned folder's own file does.

const NO_USER_CONFIG = "/definitely/not/here.json";
const DEPS = { clock: () => "2026-06-07T00:00:00Z", env: { ORANGEPRO_USER_CONFIG: NO_USER_CONFIG } as NodeJS.ProcessEnv };
const dirs: string[] = [];
beforeAll(() => vi.stubEnv("ORANGEPRO_USER_CONFIG", NO_USER_CONFIG));
afterAll(() => vi.unstubAllEnvs());
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

const SOURCE = {
  "package.json": JSON.stringify({ name: "ledger", version: "1.0.0", main: "src/index.js" }),
  "src/index.js": "exports.total = function total(lines) { return lines.reduce((a, b) => a + b.price, 0); };\n",
  "examples/demo.js": "exports.demoTotal = function demoTotal() { return 42 * 2; };\n"
};

const files = (root: string): string[] => Object.keys(loadGraph(workspacePaths(root).graphPath).manifest.files).sort();

describe("the workspace's ignore file applies to a separate scanned folder", () => {
  it("leaves out a root-level examples/ from a separate workspace, as a run inside the folder does", () => {
    const source = folder("opro-ws-ignore-src-");
    write(source, SOURCE);
    const inside = folder("opro-ws-ignore-inside-");
    write(inside, SOURCE);
    opInit(inside, DEPS);
    opAnalyze(inside, { source: inside }, DEPS);
    const workspace = folder("opro-ws-ignore-ws-");
    opInit(workspace, DEPS);
    opAnalyze(workspace, { source }, DEPS);
    expect(files(inside)).not.toContain("examples/demo.js");
    expect(files(workspace)).not.toContain("examples/demo.js");
    expect(files(workspace)).toEqual(files(inside).filter((f) => !f.startsWith(".orangepro")));
  }, 60_000);

  it("uses the workspace's own rules, and freshness and update read them the same way", () => {
    const source = folder("opro-ws-ignore-src-");
    write(source, { ...SOURCE, "scratch/tmp.js": "exports.scratch = function scratch(a) { return a * 3; };\n" });
    const workspace = folder("opro-ws-ignore-ws-");
    opInit(workspace, DEPS);
    appendFileSync(join(workspace, ".orangeproignore"), "\n/scratch/\n");
    opAnalyze(workspace, { source }, DEPS);
    expect(files(workspace)).not.toContain("scratch/tmp.js");
    // A change in an ignored folder is not a change to the graph.
    writeFileSync(join(source, "scratch/tmp.js"), "exports.scratch = function scratch(a) { return a * 4; };\n");
    expect(opStatus(workspace, DEPS).freshness).toBe("fresh");
    expect(opUpdate(workspace, {}, DEPS).status).toBe("fresh");
  }, 60_000);

  it("changes nothing when the workspace is the scanned folder", () => {
    const root = folder("opro-ws-ignore-same-");
    write(root, SOURCE);
    execFileSync("git", ["init", "-q"], { cwd: root });
    opInit(root, DEPS);
    opAnalyze(root, { source: root }, DEPS);
    expect(files(root)).toContain("src/index.js");
    expect(files(root)).not.toContain("examples/demo.js");
  }, 60_000);
});
