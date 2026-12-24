import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { heapGuard, runConfirmer, type ConfirmCandidate, type ConfirmerOutput } from "./confirm.js";

/**
 * The static link check builds one TypeScript program over every candidate test and implementation file and the
 * files their imports reach. On a large monorepo that program can need more memory than Node's default heap, and an
 * out-of-memory error in-process ends the whole run (0.2.66 release check: Twenty, after 0.2.66's import lookup).
 * So the check runs in its own process, with a heap sized from the machine. If that process still runs out of
 * memory, it runs again with the compiler's own import rules only (the 0.2.65 lookup, a smaller program). If that
 * fails too, the check is skipped and reported as partial ("memory"), as when the heap guard stops it. Results are
 * the same as in-process whenever the check fits.
 */
export type ConfirmMode = "child" | "child_reduced_lookup" | "in_process" | "skipped_memory";

export interface IsolatedConfirmInput {
  candidates: ConfirmCandidate[];
  symbolsByImpl: Map<string, string[]>;
  existingSymIds: Set<string>;
  anchorFile: string;
  heapFraction: number;
}

export interface IsolatedConfirmResult {
  output: ConfirmerOutput;
  mode: ConfirmMode;
  /** The heap the child process was given, in MB (child modes only). */
  heap_mb?: number;
}

type Spawn = (cmd: string, args: string[], input: string) => Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr" | "error">;

export interface IsolatedConfirmDeps {
  /** The compiled child script; absent when running from TypeScript sources (tests), which then run in-process. */
  childScript?: string | null;
  spawn?: Spawn;
  totalMemBytes?: number;
}

const here = dirname(fileURLToPath(import.meta.url));
const defaultChild = (): string | null => {
  const p = join(here, "confirmChild.js");
  return existsSync(p) ? p : null;
};

/** Half the machine's memory, at least 4 GB and at most 16 GB. ORANGEPRO_CONFIRM_HEAP_MB (512 or more) sets it instead. */
export function childHeapMb(totalMemBytes: number): number {
  return Math.round(Math.min(16384, Math.max(4096, (totalMemBytes / 1048576) * 0.5)));
}

const empty = (n: number): ConfirmerOutput => ({ confirmations: [], associations: [], attempted: 0, capped_downgrades: 0, completed: 0, stopped: n > 0 });

export function runConfirmerIsolated(input: IsolatedConfirmInput, deps: IsolatedConfirmDeps = {}): IsolatedConfirmResult {
  const child = deps.childScript === undefined ? defaultChild() : deps.childScript;
  if (!child || process.env.ORANGEPRO_CONFIRM_IN_PROCESS === "1") {
    const output = runConfirmer({ ...input, shouldStop: heapGuard(input.heapFraction) });
    return { output, mode: "in_process" };
  }
  const asked = Number(process.env.ORANGEPRO_CONFIRM_HEAP_MB);
  const heap = Number.isInteger(asked) && asked >= 512 ? asked : childHeapMb(deps.totalMemBytes ?? os.totalmem());
  const spawn: Spawn = deps.spawn ?? ((cmd, args, stdin) => spawnSync(cmd, args, { input: stdin, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] }));
  const attempt = (importFallback: boolean): ConfirmerOutput | null => {
    const payload = JSON.stringify({
      candidates: input.candidates,
      symbolsByImpl: [...input.symbolsByImpl],
      existingSymIds: [...input.existingSymIds],
      anchorFile: input.anchorFile,
      heapFraction: input.heapFraction,
      importFallback
    });
    const r = spawn(process.execPath, [`--max-old-space-size=${heap}`, child], payload);
    if (r.error || r.status !== 0 || r.signal) return null;
    try {
      return JSON.parse(r.stdout) as ConfirmerOutput;
    } catch {
      return null;
    }
  };
  const full = attempt(true);
  if (full) return { output: full, mode: "child", heap_mb: heap };
  const reduced = attempt(false);
  if (reduced) return { output: reduced, mode: "child_reduced_lookup", heap_mb: heap };
  return { output: empty(input.candidates.length), mode: "skipped_memory", heap_mb: heap };
}
