import { hasPythonFunctionAncestor, pythonOwnerClass, readPythonTree, type TreeSitterNode } from "../analyze/treeSitter/engine.js";
import { describePythonTarget } from "../changedTargetsPython.js";
import { EDIT_OPERATOR, unifiedFileDiff, type FaultEdit, type FaultPlanResult, type FaultPlanRefusal } from "../contracts/faultRecord.js";
import { sha256Hex, type DescribeResult, type TargetDescription } from "../contracts/targetRecord.js";
import { MARK_LOADED, MARK_RAN, SYSTEM_MARK_ENV, type MarkResult } from "./marker.js";

// A Python target for `opro system-probe`: the same three steps the JavaScript path takes
// (describe the function, plan one exact edit, add the two run-marker lines), read with the
// Python grammar `opro analyze` and `opro changed-targets` already use. No interpreter is
// started and nothing from the file is run on this machine.
//
// The marker differs from the JavaScript one in one place. A Python service's main file never
// reaches its last line while it serves, so the "this file was loaded" line goes at the top of
// the file (after the documentation string and `from __future__` imports), not at its end.

export function isPythonPath(path: string): boolean {
  return /\.py$/i.test(path);
}

/**
 * The function as the shipped reader describes it, with one more refusal: a name the file defines
 * more than once (two branches of an `if`, a property and its setter). The reader keeps the first;
 * a fault and a marker in a definition that is not the live one would read as "not exercised".
 */
export function describePythonSystemTarget(fileBytes: Buffer, symbolName: string): DescribeResult | { ok: false; refused: "grammar_unavailable" | "ambiguous_name" } {
  const described = describePythonTarget(fileBytes, symbolName);
  if (!described.ok) return described;
  const short = described.target.declared_name ?? symbolName;
  const count = readPythonTree(fileBytes.toString("utf8"), (root) => {
    let found = 0;
    const pending: TreeSitterNode[] = [root];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (node.type === "function_definition" && !hasPythonFunctionAncestor(node) && node.childForFieldName("name")?.text === short) {
        const owner = pythonOwnerClass(node);
        if ((owner ? `${owner}.${short}` : short) === symbolName) found++;
      }
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) pending.push(child);
      }
    }
    return found;
  });
  if (count !== null && count > 1) return { ok: false, refused: "ambiguous_name" };
  return described;
}

interface Reading {
  errors: number;
  /** Every node's type in source order, a leaf with its text; comments left out. */
  shape: string[];
  /** Every statement's type with its depth: what an edit inside one statement must leave as it is. */
  statements: string[];
}

function isDocstring(node: TreeSitterNode, first: boolean): boolean {
  if (!first || node.type !== "expression_statement" || node.namedChildCount !== 1) return false;
  let only = node.namedChild(0);
  // Python takes a string in brackets as documentation too.
  while (only && only.type === "parenthesized_expression" && only.namedChildCount === 1) only = only.namedChild(0);
  // A string with a value worked out inside it (an f-string) is code that runs, not documentation.
  return !!only && (only.type === "string" || only.type === "concatenated_string") && only.descendantsOfType("interpolation").length === 0;
}

function holdsStatements(node: TreeSitterNode): boolean {
  return node.type === "module" || node.type === "block";
}

function read(text: string): Reading | null {
  return readPythonTree(text, (root) => {
    let errors = 0;
    const shape: string[] = [];
    const statements: string[] = [];
    // An explicit stack, in source order: a long expression nests very deep.
    const pending: Array<[TreeSitterNode, number]> = [[root, 0]];
    while (pending.length > 0) {
      const [node, depth] = pending.pop()!;
      if (node.isError || node.isMissing) errors++;
      if (node.type === "comment") continue;
      if (node.parent && holdsStatements(node.parent) && node.isNamed) statements.push(`${depth}:${node.type}`);
      if (node.childCount === 0 || node.type === "string") {
        shape.push(`${node.type}:${node.text}`);
        if (node.type === "string" && node.hasError) errors++;
        continue;
      }
      shape.push(node.type);
      const nextDepth = holdsStatements(node) ? depth + 1 : depth;
      for (let i = node.childCount - 1; i >= 0; i--) {
        const child = node.child(i);
        if (child) pending.push([child, nextDepth]);
      }
    }
    return { errors, shape, statements };
  });
}

function lineOf(bytes: Buffer, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < bytes.length; i++) if (bytes[i] === 10) line++;
  return line;
}

/**
 * One exact edit inside a Python function, with the refusals the JavaScript planner gives: the
 * text must be what the edit names, strictly inside the body, inside one statement, a real change
 * (not comments or spacing), and it must leave every statement around it as it was.
 */
export function planPythonEdit(fileBytes: Buffer, target: TargetDescription, repoPath: string, edit: FaultEdit): FaultPlanResult {
  const refuse = (refused: FaultPlanRefusal, message: string): FaultPlanResult => ({ ok: false, refused, message });
  if (sha256Hex(fileBytes) !== target.file_sha256) return refuse("edit_mismatch", "the file is not the file the target was described from.");
  const body = target.body?.bytes;
  if (!body) return refuse("edit_outside_body", `${target.name} has no block body.`);
  const { start, end } = edit;
  if (!(Number.isSafeInteger(start) && Number.isSafeInteger(end) && 0 <= start && start < end && end <= fileBytes.length)) {
    return refuse("edit_mismatch", `[${start}, ${end}) is not a span of the file.`);
  }
  const text = fileBytes.toString("utf8");
  const charStart = fileBytes.subarray(0, start).toString("utf8").length;
  const charEnd = fileBytes.subarray(0, end).toString("utf8").length;
  if (Buffer.byteLength(text.slice(0, charStart), "utf8") !== start || Buffer.byteLength(text.slice(0, charEnd), "utf8") !== end) {
    return refuse("edit_mismatch", `[${start}, ${end}) does not start and end on characters.`);
  }
  if (!fileBytes.subarray(start, end).equals(Buffer.from(edit.original_text, "utf8"))) {
    return refuse("edit_mismatch", `the text at [${start}, ${end}) is not the original text the edit names.`);
  }
  if (!(body.start <= start && end <= body.end)) return refuse("edit_outside_body", `the edit [${start}, ${end}) does not lie inside ${target.name}'s body [${body.start}, ${body.end}).`);
  const mutated = Buffer.concat([fileBytes.subarray(0, start), Buffer.from(edit.replacement_text, "utf8"), fileBytes.subarray(end)]);
  if (mutated.equals(fileBytes)) return refuse("no_op_mutation", "the edit leaves the file unchanged.");
  const before = read(text);
  if (!before) return refuse("not_parsable", "the Python grammar is not loaded, so no position in the file can be trusted.");
  if (before.errors > 0) return refuse("not_parsable", "the file does not parse without errors, so no position in it can be trusted.");
  const mutatedText = mutated.toString("utf8");
  const after = read(mutatedText);
  const parses = !!after && after.errors === 0;
  if (parses) {
    if (before.shape.length === after!.shape.length && before.shape.every((entry, i) => entry === after!.shape[i])) {
      return refuse("no_op_mutation", "the edit changes comments or spacing only: the program is the same.");
    }
    // The smallest node that holds the whole edit must be inside one statement of the function.
    const bodyCharStart = fileBytes.subarray(0, body.start).toString("utf8").length;
    const bodyCharEnd = fileBytes.subarray(0, body.end).toString("utf8").length;
    const inOneStatement = readPythonTree(text, (root) => {
      let holder: TreeSitterNode = root;
      for (;;) {
        let next: TreeSitterNode | null = null;
        for (let i = 0; i < holder.childCount; i++) {
          const child = holder.child(i);
          if (child && child.startIndex <= charStart && charEnd <= child.endIndex) { next = child; break; }
        }
        if (!next) break;
        holder = next;
      }
      // A holder with a block inside it (an `if`, a loop, a `with`) means the edit reaches across statements.
      // An edit inside the heading of such a statement (its condition) is one place: it must end before the first block.
      const blocks = holder.descendantsOfType("block");
      const firstBlock = blocks.reduce((least, b) => Math.min(least, b ? b.startIndex : least), Number.MAX_SAFE_INTEGER);
      const compound = holdsStatements(holder) || (blocks.length > 0 && charEnd > firstBlock - 1);
      return !compound && bodyCharStart <= holder.startIndex && holder.endIndex <= bodyCharEnd;
    });
    if (!inOneStatement) return refuse("not_single_site", "the edit is not inside one statement or expression of the function: it spans more than one place.");
    if (before.statements.length !== after!.statements.length || before.statements.some((entry, i) => entry !== after!.statements[i])) {
      return refuse("not_single_site", "the edit changes how the code around it parses, not only that place.");
    }
  }
  const delta = mutated.length - fileBytes.length;
  const fn = target.function.bytes;
  return {
    ok: true,
    plan: {
      operator: EDIT_OPERATOR.id,
      site: { bytes: { start, end }, lines: { start: lineOf(fileBytes, start), end: lineOf(fileBytes, end - 1) } },
      original_text: edit.original_text,
      replacement_text: edit.replacement_text,
      original_site_sha256: sha256Hex(fileBytes.subarray(start, end)),
      mutated,
      mutated_file_sha256: sha256Hex(mutated),
      mutated_function_sha256: sha256Hex(mutated.subarray(fn.start, fn.end + delta)),
      parses,
      diff: unifiedFileDiff(repoPath, text, mutatedText)
    }
  };
}

/**
 * The marker: create an empty file, and never raise. With no variable, or a folder that cannot
 * be written, it does nothing. It binds no name (a function's `locals()` and a module's globals
 * stay as they were) and uses no name a file commonly rebinds (`open`, `os`, `Exception`).
 */
function markerBlock(indent: string, suffix: string): string {
  const step = indent.includes("\t") ? "\t" : "    ";
  const write = `(lambda o: o.environ.get("${SYSTEM_MARK_ENV}") and o.close(o.open(o.environ["${SYSTEM_MARK_ENV}"] + "/${suffix}", o.O_WRONLY | o.O_CREAT, 0o644)))(__import__("os"))`;
  return [`${indent}try:`, `${indent}${step}${write}`, `${indent}except:`, `${indent}${step}pass`, ""].join("\n");
}

/**
 * The one name the marker needs. A file that uses the name `__import__` anywhere in its code (as a
 * parameter, a loop variable, an assignment, even a call) is not marked: telling a rebinding from
 * a use would be guessing, and a marker that silently fails reads as "the function never ran".
 */
function usesImportName(text: string): boolean {
  return (
    readPythonTree(text, (root) => {
      const pending: TreeSitterNode[] = [root];
      while (pending.length > 0) {
        const node = pending.pop()!;
        if (node.type === "comment" || node.type === "string") continue;
        if (node.type === "identifier" && node.text === "__import__") return true;
        for (let k = 0; k < node.childCount; k++) {
          const child = node.child(k);
          if (child) pending.push(child);
        }
      }
      return false;
    }) ?? true
  );
}

/** The start of the line a statement begins, and its indentation; null when code precedes it on that line. */
function lineStartOf(text: string, at: number): { start: number; indent: string } | null {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const indent = text.slice(start, at);
  return /^[ \t]*$/.test(indent) ? { start, indent } : null;
}

/** The first statement of a block or module that is not its documentation string or a `__future__` import. */
function firstCode(holder: TreeSitterNode): TreeSitterNode | null {
  let first = true;
  for (let i = 0; i < holder.namedChildCount; i++) {
    const child = holder.namedChild(i);
    if (!child || child.type === "comment") continue;
    const skip = isDocstring(child, first) || child.type === "future_import_statement";
    first = false;
    if (!skip) return child;
  }
  return null;
}

export interface PythonEntry {
  /** Byte offset of the start of the line of the function's first statement, in the ORIGINAL file. */
  offset: number;
  indent: string;
}

/**
 * Where the function-entry marker goes: the line of the body's first statement that is not a
 * documentation string. Null when the body is written on the `def` line, or holds only a
 * documentation string.
 */
export function pythonEntry(file: Buffer, target: Pick<TargetDescription, "body">): PythonEntry | null {
  const body = target.body?.bytes;
  if (!body) return null;
  const text = file.toString("utf8");
  const bodyStart = file.subarray(0, body.start).toString("utf8").length;
  const bodyEnd = file.subarray(0, body.end).toString("utf8").length;
  const at = readPythonTree(text, (root) => {
    const pending: TreeSitterNode[] = [root];
    while (pending.length > 0) {
      const node = pending.pop()!;
      // The described body ends before a trailing comment; the grammar's block may include it. The start decides.
      if (node.type === "block" && node.startIndex === bodyStart && node.parent?.type === "function_definition") return firstCode(node)?.startIndex ?? null;
      if (node.endIndex < bodyStart || node.startIndex > bodyEnd) continue;
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) pending.push(child);
      }
    }
    return null;
  });
  if (at === null || at === undefined) return null;
  const line = lineStartOf(text, at);
  if (!line) return null;
  return { offset: Buffer.byteLength(text.slice(0, line.start), "utf8"), indent: line.indent };
}

/**
 * The file with both markers added. `entry` is computed on the ORIGINAL file; a fault planned at
 * or after it leaves it valid, so the same entry is used for the faulted copy. Refuses when the
 * result no longer parses.
 */
export function pythonMarkedBytes(file: Buffer, entry: PythonEntry): MarkResult {
  if (!(Number.isSafeInteger(entry.offset) && entry.offset > 0 && entry.offset < file.length)) return { ok: false, reason: "the marker's place is not inside the file." };
  const text = file.toString("utf8");
  if (usesImportName(text)) return { ok: false, reason: "the file uses the name __import__ itself, which the marker needs." };
  const before = read(text);
  if (!before) return { ok: false, reason: "the Python grammar is not loaded." };
  const moduleAt = readPythonTree(text, (root) => firstCode(root)?.startIndex ?? null);
  const moduleLine = moduleAt === null || moduleAt === undefined ? null : lineStartOf(text, moduleAt);
  if (!moduleLine || moduleLine.indent !== "") return { ok: false, reason: "no place for the load marker was found at the top of the file." };
  const loadedAt = Buffer.byteLength(text.slice(0, moduleLine.start), "utf8");
  if (loadedAt > entry.offset) return { ok: false, reason: "the load marker's place lies after the function." };
  const marked = Buffer.concat([
    file.subarray(0, loadedAt),
    Buffer.from(markerBlock("", MARK_LOADED), "utf8"),
    file.subarray(loadedAt, entry.offset),
    Buffer.from(markerBlock(entry.indent, MARK_RAN), "utf8"),
    file.subarray(entry.offset)
  ]);
  const after = read(marked.toString("utf8"));
  if (!after || after.errors > before.errors) return { ok: false, reason: "the file no longer parses with the marker added." };
  return { ok: true, bytes: marked, entry_offset: entry.offset };
}
