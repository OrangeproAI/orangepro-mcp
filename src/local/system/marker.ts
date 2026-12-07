import ts from "typescript";
import type { TargetDescription } from "../contracts/targetRecord.js";

// The run marker for a service that runs inside a deployed system. Two lines are added to the
// target's file, and nothing else changes:
//   - at the top of the target function: create an empty file the first time the function runs;
//   - at the end of the file: create a second file when the module is loaded.
// The second file is what lets an absent first file mean "the function never ran": it shows
// that this file is the one the service loaded, that its Node can write the marker, and that
// the folder is writable. Without it, reach is unknown.
//
// Neither line can throw: with no process object, no variable, an old Node or a folder that
// cannot be written, it does nothing.

export const SYSTEM_MARK_ENV = "OPRO_SYSTEM_MARK";
export const MARK_RAN = "ran";
export const MARK_LOADED = "loaded";

const write = (suffix: string): string =>
  `try{const f=globalThis.process?.getBuiltinModule?.("node:fs"),d=globalThis.process?.env?.${SYSTEM_MARK_ENV};if(f&&d)f.writeFileSync(d+"/${suffix}","")}catch{}`;

export const RAN_LINE = `{${write(MARK_RAN)}}`;
export const LOADED_LINE = `;{${write(MARK_LOADED)}}`;

export type MarkResult = { ok: true; bytes: Buffer; entry_offset: number } | { ok: false; reason: string };

function parse(path: string, text: string): ts.SourceFile {
  const kind = /\.tsx$/i.test(path) ? ts.ScriptKind.TSX : /\.jsx$/i.test(path) ? ts.ScriptKind.JSX : /\.[cm]?ts$/i.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

function errorCount(sf: ts.SourceFile): number {
  return ((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? []).length;
}

/**
 * Where the first line goes: the start of the function body's first statement that is not a
 * directive (`"use strict"` must stay first), or just before the closing brace of an empty
 * body. A byte offset in `file`. Null when the target has no block body.
 */
export function entryOffset(path: string, file: Buffer, target: Pick<TargetDescription, "function" | "body">): number | null {
  const body = target.body?.bytes;
  if (!body) return null;
  const text = file.toString("utf8");
  const sf = parse(path, text);
  const charOf = (byte: number): number => file.subarray(0, byte).toString("utf8").length;
  const byteOf = (char: number): number => Buffer.byteLength(text.slice(0, char), "utf8");
  const bodyStart = charOf(body.start);
  const bodyEnd = charOf(body.end);
  let block: ts.Block | null = null;
  const find = (node: ts.Node): void => {
    if (block) return;
    if (ts.isBlock(node) && node.getStart(sf) === bodyStart && node.end === bodyEnd) {
      block = node;
      return;
    }
    ts.forEachChild(node, find);
  };
  find(sf);
  if (!block) return null;
  const statements = (block as ts.Block).statements;
  for (const statement of statements) {
    const directive = ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);
    if (!directive) return byteOf(statement.getStart(sf));
  }
  return byteOf(bodyEnd - 1);
}

/**
 * The file with both marker lines added. `at` is the entry offset computed on the ORIGINAL file;
 * a fault planned strictly after it leaves it valid, so the same offset is used for the faulted
 * copy. Refuses when the result no longer parses.
 */
export function markedBytes(path: string, file: Buffer, at: number): MarkResult {
  if (!(Number.isSafeInteger(at) && at > 0 && at < file.length)) return { ok: false, reason: "the marker's place is not inside the file." };
  const tail = file.length > 0 && file[file.length - 1] === 10 ? "" : "\n";
  // In a TypeScript file each marker line sits alone under `// @ts-ignore`, so a build that type-checks (and
  // whose Node types may not know every name the line uses) is not failed by the marker.
  const typed = /\.[cm]?tsx?$/i.test(path);
  const ran = typed ? `\n// @ts-ignore\n${RAN_LINE}\n` : RAN_LINE;
  const loaded = typed ? `${tail}// @ts-ignore\n${LOADED_LINE}\n` : `${tail}${LOADED_LINE}\n`;
  const marked = Buffer.concat([file.subarray(0, at), Buffer.from(ran, "utf8"), file.subarray(at), Buffer.from(loaded, "utf8")]);
  const before = errorCount(parse(path, file.toString("utf8")));
  const after = errorCount(parse(path, marked.toString("utf8")));
  if (after > before) return { ok: false, reason: "the file no longer parses with the marker added." };
  return { ok: true, bytes: marked, entry_offset: at };
}
