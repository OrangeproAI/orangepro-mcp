import { hasPythonFunctionAncestor, pythonOwnerClass, readPythonTree, type TreeSitterNode } from "./analyze/treeSitter/engine.js";
import type { ParsedSource, SiteSpan } from "./changedTargets.js";
import { fileRuleRefusal, sha256Hex, type DescribeResult, type LineSpan, type SourceSpan } from "./contracts/targetRecord.js";

// How `opro changed-targets` reads a Python file. It answers the same questions
// the TypeScript reader answers (which definition holds a line, which lines are
// not code, what a definition's own code is), from the grammar `opro analyze`
// already uses. No interpreter is started and nothing from the file is run.
//
// A definition is named as the graph names it: `name`, `Class.method`,
// `Outer.Inner`. A function defined inside another function is not a symbol of
// its own: its lines belong to the function around it. When two definitions in
// one file share a name (a property and its setter, `typing.overload` variants),
// the graph keeps the first; so does this reader, and a change inside a later
// one maps to no symbol.

const TOKEN = 1;
const COMMENT = 2;

interface PythonSite {
  name: string;
  kind: "function" | "class";
  owner?: string;
  /** The definition with its decorators, `[start, end)` in string offsets. */
  statement: [number, number];
  /** The indented block after the colon. */
  body?: [number, number];
}

interface PythonFile {
  sites: PythonSite[];
  functionLike: Array<[number, number]>;
  callArguments: Set<string>;
  errors: Array<[number, number]>;
  charKind: Uint8Array;
  tokenStart: Uint8Array;
}

function span(node: TreeSitterNode): [number, number] {
  return [node.startIndex, node.endIndex];
}

/** A string statement that opens a module, class or function body: documentation, not behavior. */
function isDocstring(node: TreeSitterNode): boolean {
  if (node.type !== "expression_statement" || node.namedChildCount !== 1) return false;
  const only = node.namedChild(0);
  if (!only || (only.type !== "string" && only.type !== "concatenated_string")) return false;
  if (only.descendantsOfType("interpolation").length > 0) return false;
  const holder = node.parent;
  if (!holder) return false;
  if (holder.type === "block") {
    const owner = holder.parent;
    if (!owner || (owner.type !== "function_definition" && owner.type !== "class_definition")) return false;
  } else if (holder.type !== "module") {
    return false;
  }
  for (let i = 0; i < holder.namedChildCount; i++) {
    const child = holder.namedChild(i);
    if (!child || child.type === "comment") continue;
    return child.startIndex === node.startIndex;
  }
  return false;
}

function readPython(text: string): PythonFile | null {
  return readPythonTree(text, (root) => {
    const byName = new Map<string, PythonSite>();
    const functionLike: Array<[number, number]> = [];
    const callArguments = new Set<string>();
    const errors: Array<[number, number]> = [];
    const charKind = new Uint8Array(text.length);
    const tokenStart = new Uint8Array(text.length);
    // `#` comments only (a docstring is not one of these): what a definition's span is trimmed of at its end.
    const hashComment = new Uint8Array(text.length);
    const fill = (kind: number, start: number, end: number): void => {
      if (end <= start) return;
      charKind.fill(kind, start, end);
      if (kind === TOKEN) tokenStart[start] = 1;
    };

    // An explicit stack, in source order: a very long expression nests thousands of nodes deep.
    const pending: Array<[TreeSitterNode, boolean]> = [[root, true]];
    const visit = (node: TreeSitterNode, moduleLevel: boolean): void => {
      if (node.isError || node.isMissing) errors.push([node.startIndex, Math.max(node.endIndex, node.startIndex + 1)]);
      if (node.type === "comment") {
        fill(COMMENT, node.startIndex, node.endIndex);
        hashComment.fill(1, node.startIndex, node.endIndex);
        return;
      }
      if (isDocstring(node)) {
        fill(COMMENT, node.startIndex, node.endIndex);
        return;
      }
      // A string is one token, whatever it holds: a `#` or a blank line inside it is part of the value.
      if (node.type === "string") {
        fill(TOKEN, node.startIndex, node.endIndex);
        if (node.hasError) errors.push(span(node));
        return;
      }
      const isFunction = node.type === "function_definition";
      const isClass = node.type === "class_definition";
      if (isFunction || isClass) {
        const outer = node.parent?.type === "decorated_definition" ? node.parent : node;
        if (isFunction) functionLike.push(span(outer));
        const short = node.childForFieldName("name")?.text;
        if (short && !hasPythonFunctionAncestor(node)) {
          const owner = pythonOwnerClass(node);
          const name = owner ? `${owner}.${short}` : short;
          const body = node.childForFieldName("body");
          const site: PythonSite = {
            name,
            kind: isFunction ? "function" : "class",
            ...(owner ? { owner } : {}),
            statement: span(outer),
            ...(body ? { body: span(body) } : {})
          };
          const existing = byName.get(name);
          // The graph keeps the first definition of a name, and prefers a class over a function.
          if (!existing || (existing.kind !== "class" && isClass)) byName.set(name, site);
        }
      }
      if (node.type === "lambda") functionLike.push(span(node));
      if (moduleLevel && node.type === "call") {
        const args = node.childForFieldName("arguments");
        for (let i = 0; args && i < args.namedChildCount; i++) {
          const arg = args.namedChild(i);
          if (arg?.type === "identifier") callArguments.add(arg.text);
        }
      }
      if (node.childCount === 0) {
        fill(TOKEN, node.startIndex, node.endIndex);
        return;
      }
      const below = moduleLevel && !isFunction && node.type !== "lambda";
      for (let i = node.childCount - 1; i >= 0; i--) {
        const child = node.child(i);
        if (child) pending.push([child, below]);
      }
    };
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) visit(next[0], next[1]);
    // The grammar ends a block after the comments that follow it at the block's depth or
    // deeper. Those lines are not the definition's: its span ends at its last code or docstring.
    const trimmed = (range: [number, number]): [number, number] => {
      let end = range[1];
      while (end > range[0] && (hashComment[end - 1] === 1 || /\s/.test(text[end - 1]))) end--;
      return [range[0], end];
    };
    const sites = [...byName.values()].map((site): PythonSite => ({ ...site, statement: trimmed(site.statement), ...(site.body ? { body: trimmed(site.body) } : {}) }));
    return { sites, functionLike: functionLike.map(trimmed), callArguments, errors, charKind, tokenStart };
  });
}

interface LineIndex {
  lineCount: number;
  lineOf(offset: number): number;
  linesOf(start: number, end: number): LineSpan;
  lineStart(line: number): number;
  lineEnd(line: number): number;
}

/** Lines as git counts them: one more at every line feed. */
function lineIndex(text: string): LineIndex {
  const lineFeeds: number[] = [];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lineFeeds.push(at);
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineFeeds.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lineFeeds[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
  return {
    lineCount: lineFeeds.length + 1,
    lineOf,
    // The end offset is exclusive: its line is the line of the last character inside the span.
    linesOf: (start, end) => ({ start: lineOf(start), end: lineOf(Math.max(start, end - 1)) }),
    lineStart: (line) => (line <= 1 ? 0 : lineFeeds[line - 2] + 1),
    lineEnd: (line) => (line <= lineFeeds.length ? lineFeeds[line - 1] : text.length)
  };
}

/** One Python file as `opro changed-targets` reads it, or null when the Python grammar is not loaded. */
export function parsePythonSource(text: string): ParsedSource | null {
  const file = readPython(text);
  if (!file) return null;
  const index = lineIndex(text);
  const { charKind, tokenStart } = file;
  // Lines the grammar could not read. On those, what is a comment is not known: each counts as code.
  const unreadLine = new Uint8Array(index.lineCount + 2);
  for (const [start, end] of file.errors) {
    const lines = index.linesOf(start, end);
    unreadLine.fill(1, lines.start, lines.end + 1);
  }

  const nonCode = (line: number): boolean => {
    if (line < 1 || line > index.lineCount || unreadLine[line] === 1) return false;
    const end = Math.min(text.length, index.lineEnd(line) + 1);
    for (let at = index.lineStart(line); at < end; at++) {
      if (charKind[at] === TOKEN) return false;
      if (charKind[at] !== COMMENT && !/\s/.test(text[at])) return false;
    }
    return true;
  };

  // Each character belongs to the innermost definition around it, so a class is
  // read without its methods. Larger definitions are painted first.
  const definitions = [...file.sites].sort((a, b) => b.statement[1] - b.statement[0] - (a.statement[1] - a.statement[0]) || a.statement[0] - b.statement[0]);
  const definitionAt = new Int32Array(text.length).fill(-1);
  const definitionLine = new Uint8Array(index.lineCount + 2);
  definitions.forEach((site, at) => {
    definitionAt.fill(at, site.statement[0], site.statement[1]);
    const lines = index.linesOf(site.statement[0], site.statement[1]);
    definitionLine.fill(1, lines.start, lines.end + 1);
  });
  const ownIndex = new Map(definitions.map((site, at) => [site.name, at]));

  // A definition's own code: its tokens line by line, each line led by how far it
  // is indented. In Python the indentation decides which block a statement is in,
  // so the same tokens at another depth are different code.
  const codeOf = (site: PythonSite): string => {
    const own = ownIndex.get(site.name);
    const lines = index.linesOf(site.statement[0], site.statement[1]);
    const out: string[] = [];
    for (let line = lines.start; line <= lines.end; line++) {
      const from = Math.max(index.lineStart(line), site.statement[0]);
      const to = Math.min(index.lineEnd(line), site.statement[1]);
      const tokens: string[] = [];
      let run = -1;
      let first = -1;
      for (let at = from; at <= to; at++) {
        const inside = at < to && charKind[at] === TOKEN && definitionAt[at] === own;
        if (run >= 0 && (!inside || tokenStart[at] === 1)) {
          tokens.push(text.slice(run, at));
          run = -1;
        }
        if (inside && run < 0) {
          run = at;
          if (first < 0) first = at;
        }
      }
      if (tokens.length > 0) out.push(`${text.slice(index.lineStart(line), first).replace(/\S/g, "")}|${tokens.join(" ")}`);
    }
    return out.join("\n");
  };

  const sites = file.sites.map((site): SiteSpan => ({
    name: site.name,
    kind: site.kind,
    lines: index.linesOf(site.statement[0], site.statement[1]),
    text: text.slice(site.statement[0], site.statement[1]),
    // A Python definition starts its own line and nothing follows its block on the last one.
    before: "",
    after: "",
    code: codeOf(site),
    ...(site.owner ? { owner: site.owner } : {})
  }));

  return {
    sites,
    byName: new Map(sites.map((site) => [site.name, site])),
    notSupported: [],
    functionLike: file.functionLike.map(([start, end]) => index.linesOf(start, end)),
    callArguments: file.callArguments,
    lineCount: index.lineCount,
    nonCode,
    lineShape: (line) => (line < 1 || line > index.lineCount ? new Uint8Array(0) : charKind.subarray(index.lineStart(line), Math.min(text.length, index.lineEnd(line) + 1))),
    inDefinition: (line) => line >= 1 && line <= index.lineCount && definitionLine[line] === 1,
    // Python has no documented-private tag the kit reads.
    privateTags: () => new Map(),
    unboundFunctionsAreUnknown: true,
    errorLines: file.errors.map(([start, end]) => index.linesOf(start, end))
  };
}

/**
 * One Python function as its file shows it now: where it is, to the byte, and the
 * hash of those bytes. The function span is the definition with its decorators; a
 * decorator is part of what the name is bound to.
 */
export function describePythonTarget(fileBytes: Buffer, symbolName: string): DescribeResult | { ok: false; refused: "grammar_unavailable" } {
  const rule = fileRuleRefusal(fileBytes);
  if (rule) return { ok: false, refused: rule };
  const text = fileBytes.toString("utf8");
  const file = readPython(text);
  if (!file) return { ok: false, refused: "grammar_unavailable" };
  const site = file.sites.find((candidate) => candidate.name === symbolName);
  if (!site) return { ok: false, refused: "symbol_not_found" };
  if (site.kind !== "function") return { ok: false, refused: "not_a_function" };
  const index = lineIndex(text);
  const sourceSpan = ([start, end]: [number, number]): SourceSpan => ({
    lines: index.linesOf(start, end),
    bytes: { start: Buffer.byteLength(text.slice(0, start), "utf8"), end: Buffer.byteLength(text.slice(0, end), "utf8") }
  });
  const fn = sourceSpan(site.statement);
  const short = site.owner ? site.name.slice(site.owner.length + 1) : site.name;
  return {
    ok: true,
    target: {
      name: site.name,
      ...(site.owner ? { owner: site.owner, property: short, owner_binding: "class" } : {}),
      statement: fn,
      function: fn,
      ...(site.body ? { body: sourceSpan(site.body) } : {}),
      file_sha256: sha256Hex(fileBytes),
      function_sha256: sha256Hex(fileBytes.subarray(fn.bytes.start, fn.bytes.end)),
      mutation_route: "position",
      declared_name: short
    }
  };
}
