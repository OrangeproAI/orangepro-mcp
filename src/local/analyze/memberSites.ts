import ts from "typescript";
import type { FunctionSite } from "./symbols.js";

/**
 * Class members that are not behaviors of their own: private methods (`#name`, `private`, `protected`),
 * getters, setters and constructors. They are never counted, ranked or proven by themselves. They are
 * listed here for one purpose: to be the place of an exact edit, given together with the public function
 * that reaches them. Public methods are listed too, so a caller can follow one member to another.
 *
 * Names: `Class.name` for a method or getter, `Class.#name` for a `#private` one, `Class.name:set` for a
 * setter (its alias is the bare name), `Class.constructor` for the constructor.
 */
export function listMemberSites(content: string): FunctionSite[] {
  const sf = parse(content);
  if (!sf) return [];
  const sites: FunctionSite[] = [];
  for (const { className, member } of classMembers(sf)) {
    const named = memberName(member);
    if (!named || !member.body) continue;
    const span = (node: ts.Node): [number, number] => [node.getStart(sf), node.getEnd()];
    const setter = ts.isSetAccessorDeclaration(member);
    sites.push({
      name: `${className}.${named}${setter ? ":set" : ""}`,
      symbol_kind: "function",
      member_of: className,
      ...(setter ? { aliases: [named] } : {}),
      statement: span(member),
      fn: span(member),
      fn_kind: "method",
      key_is_identifier: true,
      body: span(member.body)
    });
  }
  return sites;
}

/**
 * Whether the function named `from` reaches the function named `to` inside this one file: `from`'s own
 * body refers to it (a call or a read of `this.name`, `this.#name`, `Class.name`, or a bare top-level
 * function name), directly or through other functions of the same file. Code inside a callback written
 * in a body counts as that body's. Nothing outside the file is followed, and nothing is run.
 */
export function reachesInFile(content: string, from: string, to: string): boolean {
  const sf = parse(content);
  if (!sf) return false;
  // One name can have two bodies (a getter and a setter): reading or writing the property may run either.
  const bodies = new Map<string, Array<{ node: ts.Node; className: string | null }>>();
  const add = (key: string, node: ts.Node, className: string | null): void => {
    bodies.set(key, [...(bodies.get(key) ?? []), { node, className }]);
  };
  for (const { className, member } of classMembers(sf)) {
    const named = memberName(member);
    if (named && member.body) add(`${className}.${named}`, member.body, className);
  }
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      add(statement.name.text, statement.body, null);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (ts.isIdentifier(declaration.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          add(declaration.name.text, init.body, null);
        }
      }
    }
  }
  const classNames = new Set([...bodies.values()].flat().map((entry) => entry.className).filter((name): name is string => name !== null));
  const start = from.replace(/:set$/, "");
  const goal = to.replace(/:set$/, "");
  if (!bodies.has(start) || !bodies.has(goal)) return false;
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const entry of bodies.get(current) ?? []) {
      for (const name of referencesIn(entry.node, entry.className, classNames)) {
        if (!bodies.has(name) || seen.has(name)) continue;
        if (name === goal) return true;
        seen.add(name);
        queue.push(name);
      }
    }
  }
  return false;
}

/**
 * The first byte of the statement that holds the bytes `[startByte, endByte)`, when that statement sits
 * directly in a block (a function body, an `if` block, a loop body in braces, a `case`). A run mark placed
 * right before it then says "the test reached this statement". Null when there is no such statement (the
 * edit sits in a braceless `if` or loop body, spans statements, or the file does not parse).
 */
export function statementStartFor(fileBytes: Buffer, startByte: number, endByte: number): number | null {
  const content = fileBytes.toString("utf8");
  const sf = parse(content);
  if (!sf) return null;
  const charAt = (byte: number): number => fileBytes.subarray(0, byte).toString("utf8").length;
  const start = charAt(startByte);
  const end = charAt(endByte);
  let found: ts.Node | null = null;
  const visit = (node: ts.Node): void => {
    if (node.getStart(sf) > start || node.getEnd() < end) return;
    const parent = node.parent;
    const inList = parent !== undefined && (ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent));
    if (inList && ts.isStatement(node)) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (found === null) return null;
  return Buffer.byteLength(content.slice(0, (found as ts.Node).getStart(sf)), "utf8");
}

function parse(content: string): ts.SourceFile | null {
  for (const [fileName, kind] of [["member.ts", ts.ScriptKind.TS], ["member.tsx", ts.ScriptKind.TSX]] as const) {
    const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, kind);
    const diagnostics = (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
    if (diagnostics.length === 0) return sf;
  }
  return null;
}

type Member = ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration | ts.ConstructorDeclaration;

function classMembers(sf: ts.SourceFile): Array<{ className: string; member: Member }> {
  const out: Array<{ className: string; member: Member }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const className = node.name?.text
        ?? (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name.text : null);
      if (className) {
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || ts.isConstructorDeclaration(member)) {
            out.push({ className, member });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function memberName(member: Member): string | null {
  if (ts.isConstructorDeclaration(member)) return "constructor";
  const name = member.name;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  return null;
}

/** Names of same-file functions a body refers to, in the keys `reachesInFile` uses. */
function referencesIn(body: ts.Node, className: string | null, classNames: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    // A class written inside the body has its own `this`.
    if (ts.isClassLike(node)) return;
    if (ts.isPropertyAccessExpression(node)) {
      const owner = node.expression;
      const property = node.name.text;
      if (owner.kind === ts.SyntaxKind.ThisKeyword && className) found.add(`${className}.${property}`);
      else if (ts.isIdentifier(owner) && classNames.has(owner.text)) found.add(`${owner.text}.${property}`);
    } else if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isPropertyName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const isDeclaredName = (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isPropertyAssignment(parent)) && (parent as { name?: ts.Node }).name === node;
      if (!isPropertyName && !isDeclaredName) found.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}
