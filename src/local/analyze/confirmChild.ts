// The static link check in its own process (see confirmIsolated.ts): reads its input as JSON on stdin, writes the
// result as JSON on stdout. An out-of-memory error ends only this process.
import { heapGuard, runConfirmer } from "./confirm.js";

const chunks: Buffer[] = [];
process.stdin.on("data", (c: Buffer) => chunks.push(c));
process.stdin.on("end", () => {
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    candidates: Parameters<typeof runConfirmer>[0]["candidates"];
    symbolsByImpl: Array<[string, string[]]>;
    existingSymIds: string[];
    anchorFile: string;
    heapFraction: number;
    importFallback: boolean;
  };
  const output = runConfirmer({
    candidates: input.candidates,
    symbolsByImpl: new Map(input.symbolsByImpl),
    existingSymIds: new Set(input.existingSymIds),
    anchorFile: input.anchorFile,
    importFallback: input.importFallback,
    shouldStop: heapGuard(input.heapFraction)
  });
  process.stdout.write(JSON.stringify(output));
});
