import { readPythonTree, type TreeSitterNode as Node } from "./treeSitter/engine.js";

/**
 * What Python route linking (pyRouteLinks.ts) needs from one file, read by syntax only.
 *
 * The reader records what it understands (routes, includes, fixtures, tests, clients) and, separately,
 * EVERY use of every module name and function parameter. The linker then asks whether each use of an
 * application is one it understands. A use it does not understand makes the application unclear, so a
 * new way of adding a route shows up as "unclear", never as a missing route.
 */

export type Expr = { kind: "name"; name: string } | { kind: "attr"; base: string; attr: string };
export type Seg = string | null;

export interface ImportBinding {
  module: string;
  name?: string; // undefined: the local name is the module itself
}

/** A client-building call: `X…Client(app)`, or `X…Client(…)` with the app inside its transport or `app=`. */
export interface ClientBuild {
  app: Expr;
  callee: Expr | null;
  base: string | null; // path of `base_url` ("" without one); null when it cannot be read
}

export interface VarInfo {
  line: number;
  callee: Expr | null;
  constructs: boolean; // the callee's last name is capitalised: a class, not a factory
  plain: boolean; // no `routes=` and no `*args`/`**kwargs`: what it was built with is all visible
  prefix: string | null | undefined; // undefined: none; null: not readable
  firstArg: Expr | null;
  client: ClientBuild | null;
}

export interface RouteDecl {
  owner: string;
  methods: string[]; // empty: unreadable
  path: string | null;
  handler: string;
  line: number;
  conditional: boolean;
}

export interface MountDecl {
  owner: string;
  method: string;
  target: Expr | null;
  prefix: string | null | undefined;
  line: number;
  conditional: boolean;
}

/** How one occurrence of a name is used. */
type UseKind =
  | { kind: "ok" } // reads nothing that could add a route
  | { kind: "read" } // a route decorator or include this reader records
  | { kind: "unknown"; front: boolean } // `front`: reaches the route list itself, so order proves nothing
  | { kind: "arg"; callee: Expr | null; calleeRoot: string; slot: number | string; assignedTo?: string }
  | { kind: "alias"; name: string };
export type Use = UseKind & {
  line: number;
  within?: string; // the module-level function or class it is inside; absent when it runs as the module loads
};

export interface Scope {
  counts: Map<string, number>; // how many times each name is bound here, parameters included
  imports: Map<string, ImportBinding>;
}

export interface FixtureInfo {
  name: string;
  fn: string;
  params: string[];
  client: ClientBuild | null;
  value: Expr | null;
  scope: Scope;
  line: number;
  skips: boolean;
  conditional: boolean; // defined under an `if` or `except`: it may not exist
}

export interface RequestCall {
  receiver: string;
  verb: string;
  segments: Seg[] | null;
  slash: boolean; // the path ends with a slash
  line: number;
}

export interface TestInfo {
  name: string;
  className?: string;
  params: string[];
  clients: Map<string, ClientBuild>;
  changed: Set<string>; // names whose attributes the test sets
  scope: Scope;
  calls: RequestCall[];
  overridden: Set<string>;
}

export interface FunctionInfo {
  params: string[];
  uses: Map<string, Use[]>;
}

export interface ClassInfo {
  bases: string[];
  fixtures: Map<string, FixtureInfo[]>;
  otherNames: Set<string>; // class attributes that are not fixtures
}

export interface PyFileInfo {
  rel: string;
  role: "test" | "source";
  scope: Scope;
  bindLine: Map<string, number>; // line of the (last) module-level binding
  starImports: Array<{ module: string; line: number }>;
  exports: Set<string> | "all" | "unreadable"; // what `__all__` lets a star import take
  plugins: string[];
  loads: string[]; // every module an import anywhere in the file names
  vars: Map<string, VarInfo>;
  definitions: Set<string>;
  functionDefs: Map<string, number>;
  routes: RouteDecl[];
  mounts: MountDecl[];
  uses: Map<string, Use[]>; // module names, as used anywhere in the file
  attrUses: Map<string, Use[]>; // "name.attr" of module names
  functions: Map<string, FunctionInfo>; // module functions, and `Class.__init__`
  fixtures: Map<string, FixtureInfo[]>;
  classes: Map<string, ClassInfo>;
  tests: TestInfo[];
  moduleSkipped: boolean;
  overridden: Set<string>; // names a module-level `pytestmark` parametrizes
}

export const VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const MULTI_METHOD = new Set(["route", "api_route"]);
export const MOUNT_METHODS = new Set(["include_router", "register_blueprint", "mount"]);
/** Methods and attributes of an application or router that add no route and change no route's path. */
const HARMLESS = new Set([
  "add_middleware", "middleware", "exception_handler", "add_exception_handler", "errorhandler", "register_error_handler",
  "on_event", "add_event_handler", "lifespan", "openapi", "openapi_schema", "openapi_tags", "url_path_for", "url_for", "build_middleware_stack",
  "before_request", "after_request", "teardown_request", "teardown_appcontext", "before_first_request", "before_app_request",
  "after_app_request", "context_processor", "app_context", "test_request_context", "shell_context_processor", "template_filter",
  "template_global", "template_test", "jinja_env", "cli", "config", "logger", "extensions", "state", "dependency_overrides",
  "title", "version", "description", "debug", "testing", "secret_key", "name", "run", "routes", "json", "static_folder", "websocket"
]);

const MARK = "\u0000";

export function named(node: Node | null | undefined): Node[] {
  if (!node) return [];
  const out: Node[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i);
    if (c) out.push(c);
  }
  return out;
}

function lastPart(text: string): string {
  return text.split(".").pop() ?? "";
}

function moduleName(node: Node | null | undefined): string | null {
  if (node?.type === "dotted_name") return node.text;
  if (node?.type === "relative_import") return node.text.replace(/\s+/g, "");
  return null;
}

function stringPrefix(node: Node): string {
  return (named(node).find((c) => c.type === "string_start")?.text ?? "").replace(/["']/g, "");
}

/** A plain string's value (or a module string constant's); null for anything computed. */
function plainString(node: Node | null | undefined, constants?: ReadonlyMap<string, string>): string | null {
  if (!node) return null;
  if (node.type === "identifier") return constants?.get(node.text) ?? null;
  if (node.type === "concatenated_string") {
    const parts = named(node).map((p) => plainString(p));
    return parts.every((p): p is string => p !== null) ? parts.join("") : null;
  }
  if (node.type !== "string" || /[fFbB]/.test(stringPrefix(node))) return null;
  let out = "";
  for (const c of named(node)) {
    if (c.type === "string_content") out += c.text;
    else if (c.type === "interpolation") return null;
  }
  return out;
}

/** A path's segments (`null` = a value standing for one whole segment), or null when it cannot be read. */
function pathSegments(text: string): { segments: Seg[] | null; slash: boolean } {
  const path = text.split("?")[0]!.split("#")[0]!;
  const slash = path.length > 1 && path.endsWith("/");
  const none = { segments: null, slash };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.startsWith("//") || path.startsWith(MARK) || /%2f|\\|\/\/|\/\.\.?(\/|$)/i.test(path)) return none;
  const out: Seg[] = [];
  for (const s of path.split("/").filter(Boolean)) {
    if (s === MARK) out.push(null);
    else if (s.includes(MARK)) return none; // a value inside a segment: not one whole segment
    else out.push(s);
  }
  return { segments: out, slash };
}

function requestPath(node: Node | null | undefined, slashValues: ReadonlySet<string>): { segments: Seg[] | null; slash: boolean } {
  const none = { segments: null, slash: false };
  if (!node) return none;
  const plain = plainString(node);
  if (plain !== null) return pathSegments(plain);
  let text = "";
  for (const part of node.type === "concatenated_string" ? named(node) : [node]) {
    if (part.type !== "string" || /[bB]/.test(stringPrefix(part))) return none;
    for (const c of named(part)) {
      if (c.type === "string_content") text += c.text;
      else if (c.type === "interpolation") {
        if (text.includes("?")) continue; // a value in the query string
        const e = c.childForFieldName("expression") ?? named(c)[0];
        const root = e?.text.match(/^[A-Za-z_]\w*/)?.[0] ?? "";
        if (slashValues.has("*") || slashValues.has(root)) return none;
        text += MARK;
      }
    }
  }
  return pathSegments(text);
}

export function exprOf(node: Node | null | undefined): Expr | null {
  if (node?.type === "identifier") return { kind: "name", name: node.text };
  if (node?.type === "attribute") {
    const obj = node.childForFieldName("object");
    const attr = node.childForFieldName("attribute");
    if (obj?.type === "identifier" && attr) return { kind: "attr", base: obj.text, attr: attr.text };
  }
  return null;
}

function callArgs(call: Node): { positional: Node[]; keywords: Map<string, Node>; splat: boolean } {
  const positional: Node[] = [];
  const keywords = new Map<string, Node>();
  let splat = false;
  for (const a of named(call.childForFieldName("arguments"))) {
    if (a.type === "keyword_argument") {
      const k = a.childForFieldName("name")?.text;
      const v = a.childForFieldName("value");
      if (k && v) keywords.set(k, v);
    } else if (a.type === "list_splat" || a.type === "dictionary_splat") splat = true;
    else if (a.type !== "comment") positional.push(a);
  }
  return { positional, keywords, splat };
}

function stripAwait(node: Node | null | undefined): Node | null {
  if (!node) return null;
  return node.type === "await" || node.type === "parenthesized_expression" ? stripAwait(named(node)[0]) : node;
}

function calleeText(e: Node | null): string {
  return (e?.type === "call" ? e.childForFieldName("function")?.text : e?.text) ?? "";
}

/** The application a transport serves: `ASGITransport(app=app)` or `ASGITransport(app)`. */
function transportApp(node: Node | null, calls: ReadonlyMap<string, Node>): Expr | null {
  const call = node?.type === "identifier" ? (calls.get(node.text) ?? null) : stripAwait(node);
  if (call?.type !== "call" || !/Transport$/.test(lastPart(calleeText(call)))) return null;
  const { positional, keywords, splat } = callArgs(call);
  return splat ? null : exprOf(keywords.get("app") ?? positional[0]);
}

function clientBuild(node: Node | null | undefined, calls: ReadonlyMap<string, Node>, constants: ReadonlyMap<string, string>): ClientBuild | null {
  const call = stripAwait(node);
  const fn = call?.type === "call" ? call.childForFieldName("function") : null;
  if (!call || !fn || !/Client$/.test(lastPart(fn.text))) return null;
  const { positional, keywords, splat } = callArgs(call);
  if (splat) return null;
  const transport = keywords.get("transport");
  const app = transport ? transportApp(transport, calls) : exprOf(keywords.get("app") ?? positional[0]);
  if (!app) return null;
  let base: string | null = "";
  if (keywords.has("root_path")) base = null;
  const baseNode = keywords.get("base_url");
  if (baseNode && base !== null) {
    const url = plainString(baseNode, constants);
    const m = url?.match(/^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*([^?#]*)/i);
    base = m ? m[1]! : url?.startsWith("/") ? url : null;
  }
  return { app, callee: exprOf(fn), base };
}

// ---- Bindings

function bindTargets(n: Node | null, bind: (name: string, line: number) => void): void {
  if (!n) return;
  if (n.type === "identifier") bind(n.text, n.startPosition.row + 1);
  else if (n.type === "attribute" || n.type === "subscript" || n.type === "call") return;
  else for (const c of named(n)) bindTargets(c, bind);
}

const COMPREHENSIONS = new Set(["list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression"]);

/**
 * Names bound in one scope. Comprehension and `case` targets, and names a `global` hands to another
 * scope, count as bindings too: each makes a later use of the name unclear, which is the safe reading.
 */
function bindScope(root: Node, params: string[] = []): { scope: Scope; lines: Map<string, number>; globals: Set<string> } {
  const counts = new Map<string, number>();
  const imports = new Map<string, ImportBinding>();
  const lines = new Map<string, number>();
  const globals = new Set<string>();
  const bind = (name: string | undefined, line: number): void => {
    if (!name) return;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    lines.set(name, line);
  };
  for (const p of params) bind(p, 0);
  const visit = (n: Node): void => {
    for (const c of named(n)) {
      const line = c.startPosition.row + 1;
      if (c.type === "function_definition" || c.type === "class_definition") {
        bind(c.childForFieldName("name")?.text, line);
        continue;
      }
      if (c.type === "decorated_definition") {
        bind(c.childForFieldName("definition")?.childForFieldName("name")?.text, line);
        continue;
      }
      if (c.type === "lambda") continue;
      if (c.type === "assignment" || c.type === "augmented_assignment" || c.type === "for_statement" || c.type === "for_in_clause") bindTargets(c.childForFieldName("left"), bind);
      else if (c.type === "named_expression") bindTargets(c.childForFieldName("name"), bind);
      else if (c.type === "as_pattern") bindTargets(c.childForFieldName("alias"), bind);
      else if (c.type === "case_pattern") bindTargets(c, bind);
      else if (c.type === "delete_statement") bindTargets(c, bind);
      else if (c.type === "global_statement" || c.type === "nonlocal_statement") {
        for (const g of named(c)) {
          globals.add(g.text);
          bind(g.text, line);
        }
        continue;
      } else if (c.type === "import_from_statement" || c.type === "import_statement") {
        const modNode = c.childForFieldName("module_name");
        const mod = moduleName(modNode);
        for (const x of named(c)) {
          if (modNode && x.id === modNode.id) continue;
          const full = x.type === "aliased_import" ? x.childForFieldName("name")?.text : x.type === "dotted_name" ? x.text : undefined;
          if (!full) continue;
          const alias = x.type === "aliased_import" ? x.childForFieldName("alias")?.text : undefined;
          const local = alias ?? (c.type === "import_statement" ? full.split(".")[0]! : full);
          bind(local, line);
          if (c.type === "import_statement") imports.set(local, { module: alias ? full : local });
          else if (mod) imports.set(local, { module: mod, name: full });
        }
        continue;
      }
      visit(c);
    }
  };
  visit(root);
  return { scope: { counts, imports }, lines, globals };
}

/** Nodes of one scope, skipping nested functions, classes and lambdas. */
function walkScope(node: Node, visit: (n: Node) => void): void {
  for (const c of named(node)) {
    if (c.type === "function_definition" || c.type === "class_definition" || c.type === "lambda" || c.type === "decorated_definition") continue;
    visit(c);
    walkScope(c, visit);
  }
}

/** Parameters pytest fills with fixtures: those without a default. */
function paramNames(fn: Node): { fixtures: string[]; all: string[] } {
  const fixtures: string[] = [];
  const all: string[] = [];
  for (const p of named(fn.childForFieldName("parameters"))) {
    const withDefault = p.type === "default_parameter" || p.type === "typed_default_parameter";
    const id = p.type === "identifier" ? p : withDefault ? p.childForFieldName("name") : p.type === "typed_parameter" ? named(p).find((c) => c.type === "identifier") : undefined;
    if (!id?.text) continue;
    all.push(id.text);
    if (!withDefault) fixtures.push(id.text);
  }
  return { fixtures, all };
}

// ---- Uses

const BLOCKS = new Set(["block", "if_statement", "else_clause", "elif_clause", "try_statement", "except_clause", "finally_clause", "with_statement"]);

/** A statement that runs once, at module level (possibly under an `if`), not in a loop, function or class. */
function atModuleLevel(statement: Node): boolean {
  let p = statement.parent;
  while (p && BLOCKS.has(p.type)) p = p.parent;
  return p?.type === "module";
}

function isRegistration(call: Node, method: string): boolean {
  const p = call.parent;
  if (VERBS.has(method) || MULTI_METHOD.has(method)) {
    const def = p?.type === "decorator" ? p.parent : null;
    return def?.type === "decorated_definition" && def.childForFieldName("definition")?.type === "function_definition" && atModuleLevel(def);
  }
  return MOUNT_METHODS.has(method) && p?.type === "expression_statement" && atModuleLevel(p) && !callArgs(call).splat;
}

function classifyUse(node: Node): UseKind {
  const p = node.parent;
  if (!p) return { kind: "unknown", front: false };
  if (p.type === "attribute") {
    const m = p.childForFieldName("attribute")?.text ?? "";
    const gp = p.parent;
    if (gp?.type === "call" && gp.childForFieldName("function")?.id === p.id && isRegistration(gp, m)) return { kind: "read" };
    // Reading `app.routes` is harmless; calling something on it (`app.routes.append`) is not.
    return HARMLESS.has(m) && !(m === "routes" && gp?.type === "attribute") ? { kind: "ok" } : { kind: "unknown", front: m === "router" || m === "routes" };
  }
  const argList = p.type === "keyword_argument" ? p.parent : p;
  if (argList?.type === "argument_list" && argList.parent?.type === "call") {
    const call = argList.parent;
    const fn = call.childForFieldName("function");
    const callee = exprOf(fn);
    // Handing a router to an include: the application that includes it reads it.
    if (callee?.kind === "attr" && MOUNT_METHODS.has(callee.attr) && isRegistration(call, callee.attr)) return { kind: "ok" };
    const slot = p.type === "keyword_argument" ? (p.childForFieldName("name")?.text ?? "") : named(argList).filter((c) => c.type !== "comment").findIndex((c) => c.id === node.id);
    let up = call.parent;
    while (up && (up.type === "await" || up.type === "parenthesized_expression")) up = up.parent;
    const left = up?.type === "assignment" ? up.childForFieldName("left") : null;
    return { kind: "arg", callee, calleeRoot: fn?.text.match(/^[A-Za-z_]\w*/)?.[0] ?? "", slot, ...(left?.type === "identifier" ? { assignedTo: left.text } : {}) };
  }
  if (p.type === "assignment" && p.childForFieldName("right")?.id === node.id) {
    const left = p.childForFieldName("left");
    if (left?.type === "identifier") return { kind: "alias", name: left.text };
    return left?.type === "attribute" ? { kind: "ok" } : { kind: "unknown", front: false };
  }
  const harmless = new Set(["return_statement", "yield", "expression_statement", "comparison_operator", "boolean_operator", "not_operator", "if_statement", "assert_statement"]);
  return harmless.has(p.type) ? { kind: "ok" } : { kind: "unknown", front: false };
}

// ---- Fixtures and tests

function decoratorExpr(dec: Node): Node | null {
  return named(dec)[0] ?? null;
}

function fixtureName(decorators: Node[]): { name?: string } | null {
  for (const dec of decorators) {
    const e = decoratorExpr(dec);
    if (!/(^|\.)fixture$/.test(calleeText(e))) continue;
    const nameKw = e?.type === "call" ? callArgs(e).keywords.get("name") : undefined;
    if (!nameKw) return {};
    return { name: plainString(nameKw) ?? `${MARK}unreadable` };
  }
  return null;
}

/** Marks under which the test body never runs: `skip`, an alias of it, `skipif(True)`, `xfail(run=False)`. */
function isSkipMark(e: Node | null, aliases: ReadonlySet<string>): boolean {
  if (!e) return false;
  if (e.type === "list" || e.type === "tuple") return named(e).some((x) => isSkipMark(x, aliases));
  const callee = calleeText(e);
  if (/(^|\.)skip$/.test(callee) || aliases.has(callee)) return true;
  if (e.type !== "call") return false;
  const { positional, keywords } = callArgs(e);
  if (/(^|\.)(skipif|skipIf)$/.test(callee)) return (positional[0] ?? keywords.get("condition"))?.text === "True";
  if (/(^|\.)skipUnless$/.test(callee)) return positional[0]?.text === "False";
  return /(^|\.)xfail$/.test(callee) && keywords.get("run")?.text === "False";
}

/** Names a `parametrize` gives values to, and those whose values could hold a slash ("*": unreadable). */
function readParametrize(marks: Array<Node | null>, names: Set<string>, slash: Set<string>): void {
  for (const e of marks) {
    if (e?.type === "list" || e?.type === "tuple") {
      readParametrize(named(e), names, slash);
      continue;
    }
    if (e?.type !== "call" || !/(^|\.)parametrize$/.test(calleeText(e))) continue;
    const { positional, keywords } = callArgs(e);
    const argNode = positional[0] ?? keywords.get("argnames") ?? null;
    const valNode = positional[1] ?? keywords.get("argvalues") ?? null;
    const plain = plainString(argNode);
    const each = argNode && (argNode.type === "list" || argNode.type === "tuple") ? named(argNode).map((x) => plainString(x)) : [null];
    const args = plain !== null ? plain.split(",").map((x) => x.trim()).filter(Boolean) : each.every((x): x is string => x !== null) ? each : ["*"];
    for (const n of args) names.add(n);
    const holdsSlash = (v: Node | undefined): boolean => {
      if (!v) return true;
      if (v.type === "string" || v.type === "concatenated_string") return (plainString(v) ?? "/").includes("/");
      return !["integer", "float", "true", "false", "none"].includes(v.type);
    };
    const rows = valNode && (valNode.type === "list" || valNode.type === "tuple") ? named(valNode).filter((c) => c.type !== "comment") : null;
    args.forEach((n, i) => {
      const unsafe = !rows || rows.some((row) => {
        const cells = row.type === "call" && /(^|\.)param$/.test(calleeText(row)) ? callArgs(row).positional : args.length > 1 && (row.type === "tuple" || row.type === "list") ? named(row) : [row];
        return args.length > 1 && cells.length !== args.length ? true : holdsSlash(cells[i]);
      });
      if (unsafe) slash.add(n);
    });
  }
}

/**
 * The line after which nothing in this body runs for certain: an unconditional return, raise or
 * `pytest.skip(…)`. One under an `if` depends on the environment, as `skipif(…)` does, and stops nothing here.
 */
function endLine(body: Node, skipNames: ReadonlySet<string>, returns: boolean): number {
  for (const s of named(body)) {
    const line = s.startPosition.row + 1;
    if (s.type === "raise_statement" || (returns && s.type === "return_statement")) return line;
    const call = s.type === "expression_statement" ? stripAwait(named(s)[0]) : null;
    const t = call?.type === "call" ? calleeText(call) : "";
    if (/^pytest\.(skip|xfail|exit)$/.test(t) || /^self\.skipTest$/.test(t) || skipNames.has(t)) return line;
    if (s.type === "with_statement" || s.type === "try_statement") {
      const inner = endLine(s.childForFieldName("body") ?? s, skipNames, returns);
      if (inner < LAST_LINE) return inner;
    }
  }
  return LAST_LINE;
}

const LAST_LINE = Number.MAX_SAFE_INTEGER;

function underFalse(node: Node, stop: Node): boolean {
  for (let n: Node | null = node; n && n.id !== stop.id; n = n.parent) {
    if (n.parent?.type === "if_statement" && /^(False|0|None)$/.test(n.parent.childForFieldName("condition")?.text ?? "")) return true;
  }
  return false;
}

interface FileContext {
  constants: ReadonlyMap<string, string>;
  skipAliases: ReadonlySet<string>; // marks
  skipNames: ReadonlySet<string>; // `from pytest import skip`
}

/** Calls assigned once to a name in this body, for `transport = ASGITransport(app=app)`. */
function callsIn(body: Node, scope: Scope): Map<string, Node> {
  const out = new Map<string, Node>();
  walkScope(body, (n) => {
    if (n.type !== "assignment") return;
    const left = n.childForFieldName("left");
    const right = stripAwait(n.childForFieldName("right"));
    if (left?.type === "identifier" && right?.type === "call" && scope.counts.get(left.text) === 1) out.set(left.text, right);
  });
  return out;
}

function clientsIn(body: Node, scope: Scope, ctx: FileContext, calls: ReadonlyMap<string, Node>): Map<string, ClientBuild> {
  const out = new Map<string, ClientBuild>();
  const record = (name: string | undefined, call: Node | null): void => {
    const c = name && scope.counts.get(name) === 1 ? clientBuild(call, calls, ctx.constants) : null;
    if (c) out.set(name!, c);
  };
  walkScope(body, (n) => {
    if (n.type === "as_pattern" && n.parent?.type === "with_item") {
      const alias = n.childForFieldName("alias");
      const id = alias?.type === "identifier" ? alias : named(alias).length === 1 ? named(alias)[0]! : null;
      if (id?.type === "identifier") record(id.text, named(n)[0] ?? null);
    } else if (n.type === "assignment") {
      const left = n.childForFieldName("left");
      if (left?.type === "identifier") record(left.text, n.childForFieldName("right"));
    }
  });
  return out;
}

/** Names whose attributes the body sets or replaces (`client.base_url = …`, `setattr(client, …)`). */
function changedNames(body: Node): Set<string> {
  const out = new Set<string>();
  const harmless = new Set(["headers", "cookies", "auth", "timeout", "follow_redirects"]);
  walkScope(body, (n) => {
    if (n.type === "assignment" || n.type === "augmented_assignment") {
      const stack = [n.childForFieldName("left")];
      while (stack.length > 0) {
        const t = stack.pop();
        if (t?.type === "attribute") {
          const e = exprOf(t);
          if (e?.kind === "attr" && !harmless.has(e.attr)) out.add(e.base);
        } else if (t && t.type !== "subscript" && t.type !== "identifier") stack.push(...named(t));
      }
    } else if (n.type === "call" && /(^|\.)(setattr|object)$/.test(calleeText(n))) {
      const first = callArgs(n).positional[0];
      if (first?.type === "identifier") out.add(first.text);
    }
  });
  return out;
}

function readFixture(fn: Node, name: string | undefined, isMethod: boolean, ctx: FileContext): FixtureInfo | null {
  const fnName = fn.childForFieldName("name")?.text;
  const body = fn.childForFieldName("body");
  if (!fnName || !body) return null;
  const { fixtures, all } = paramNames(fn);
  const { scope } = bindScope(body, all);
  const calls = callsIn(body, scope);
  const clients = clientsIn(body, scope, ctx, calls);
  const changed = changedNames(body);
  const results: Node[] = [];
  walkScope(body, (n) => {
    if (n.type === "yield" || n.type === "return_statement") {
      const v = named(n)[0];
      if (v) results.push(v);
    }
  });
  let client: ClientBuild | null = null;
  let value: Expr | null = null;
  let unclear = results.length === 0;
  for (const r of results) {
    const node = stripAwait(r);
    const e = exprOf(node);
    const built = e?.kind === "name" ? clients.get(e.name) : clientBuild(node, calls, ctx.constants);
    if (e && changed.has(e.kind === "name" ? e.name : e.base)) unclear = true;
    if (built) {
      if (client && JSON.stringify(client) !== JSON.stringify(built)) unclear = true;
      client = built;
    } else if (e) {
      if (value && JSON.stringify(value) !== JSON.stringify(e)) unclear = true;
      value = e;
    } else unclear = true;
  }
  if (unclear || (client && value)) client = value = null;
  return { name: name ?? fnName, fn: fnName, params: isMethod ? fixtures.slice(1) : fixtures, client, value, scope, line: fn.startPosition.row + 1, skips: endLine(body, ctx.skipNames, false) < Math.min(LAST_LINE, ...results.map((r) => r.startPosition.row + 1)), conditional: false };
}

function readTest(fn: Node, className: string | undefined, marks: Array<Node | null>, ctx: FileContext): TestInfo | null {
  const name = fn.childForFieldName("name")?.text;
  const body = fn.childForFieldName("body");
  if (!name?.startsWith("test") || !body) return null;
  const { fixtures, all } = paramNames(fn);
  const { scope } = bindScope(body, all);
  const overridden = new Set<string>();
  const slash = new Set<string>();
  readParametrize(marks, overridden, slash);
  const test: TestInfo = { name, ...(className ? { className } : {}), params: className ? fixtures.slice(1) : fixtures, clients: clientsIn(body, scope, ctx, callsIn(body, scope)), changed: changedNames(body), scope, calls: [], overridden };
  if (marks.some((m) => isSkipMark(m, ctx.skipAliases))) return test;
  const end = endLine(body, ctx.skipNames, true);
  walkScope(body, (n) => {
    if (n.type !== "call" || n.startPosition.row + 1 >= end) return;
    const f = exprOf(n.childForFieldName("function"));
    if (f?.kind !== "attr" || !VERBS.has(f.attr) || underFalse(n, body)) return;
    const { positional, keywords } = callArgs(n);
    test.calls.push({ receiver: f.base, verb: f.attr, ...requestPath(positional[0] ?? keywords.get("url"), slash), line: n.startPosition.row + 1 });
  });
  return test;
}

// ---- One file

function addTo<K, T>(map: Map<K, T[]>, key: K, v: T): void {
  const list = map.get(key);
  if (list) list.push(v);
  else map.set(key, [v]);
}

/** Null when the grammar is not loaded; throws on a file it cannot read whole (a syntax error, or nesting too deep). */
export function readPythonFile(rel: string, role: "test" | "source", content: string): PyFileInfo | null {
  return readPythonTree(content, (root) => {
    if (root.hasError) throw new Error("syntax");
    const { scope, lines } = bindScope(root);
    const info: PyFileInfo = {
      rel, role, scope, bindLine: lines, starImports: [], exports: "all", plugins: [], loads: [], vars: new Map(), definitions: new Set(), functionDefs: new Map(), routes: [], mounts: [],
      uses: new Map(), attrUses: new Map(), functions: new Map(), fixtures: new Map(), classes: new Map(), tests: [], moduleSkipped: false, overridden: new Set()
    };
    readUses(root, info);

    const statements: Array<{ node: Node; conditional: boolean }> = [];
    const collect = (node: Node, conditional: boolean): void => {
      for (const c of named(node)) {
        if (!BLOCKS.has(c.type)) statements.push({ node: c, conditional });
        else collect(c, conditional || c.type === "if_statement" || c.type === "elif_clause" || c.type === "else_clause" || c.type === "except_clause");
      }
    };
    collect(root, false);

    const constants = new Map<string, string>();
    const skipAliases = new Set<string>();
    const skipNames = new Set([...scope.imports].filter(([, b]) => b.module === "pytest" && (b.name === "skip" || b.name === "xfail")).map(([local]) => local));
    const assignments = statements.flatMap(({ node, conditional }) => {
      const e = node.type === "expression_statement" ? named(node)[0] : null;
      const left = e?.type === "assignment" ? e.childForFieldName("left") : null;
      const right = e?.type === "assignment" ? stripAwait(e.childForFieldName("right")) : null;
      return left?.type === "identifier" && right ? [{ name: left.text, right, line: node.startPosition.row + 1, conditional }] : [];
    });
    const moduleCalls = new Map<string, Node>();
    for (const a of assignments) {
      const value = plainString(a.right);
      if (value !== null && scope.counts.get(a.name) === 1 && !a.conditional) constants.set(a.name, value);
      if (/(^|\.)mark\.(skip|skipif|xfail)$/.test(calleeText(a.right)) && isSkipMark(a.right, new Set())) skipAliases.add(a.name);
      if (a.right.type === "call" && scope.counts.get(a.name) === 1) moduleCalls.set(a.name, a.right);
    }
    const ctx: FileContext = { constants, skipAliases, skipNames };
    if (scope.counts.has("__all__")) {
      const list = scope.counts.get("__all__") === 1 ? assignments.find((a) => a.name === "__all__" && !a.conditional)?.right : undefined;
      const names = list && (list.type === "list" || list.type === "tuple") ? named(list).filter((c) => c.type !== "comment").map((c) => plainString(c)) : [null];
      info.exports = names.every((n): n is string => n !== null) && (info.uses.get("__all__") ?? []).length === 0 ? new Set(names) : "unreadable";
    }
    const moduleMarks: Node[] = [];
    for (const a of assignments) {
      if (a.name === "pytest_plugins") for (const it of a.right.type === "string" ? [a.right] : named(a.right)) info.plugins.push(plainString(it) ?? `${MARK}unreadable`);
      else if (a.name === "pytestmark") moduleMarks.push(a.right);
      else if (a.name === "__test__" && a.right.type === "false") info.moduleSkipped = true;
      if (a.right.type !== "call") continue;
      const { positional, keywords, splat } = callArgs(a.right);
      const prefixNode = keywords.get("prefix") ?? keywords.get("url_prefix");
      const fnNode = a.right.childForFieldName("function");
      info.vars.set(a.name, {
        line: a.line,
        callee: exprOf(fnNode),
        constructs: /^[A-Z]/.test(lastPart(fnNode?.text ?? "")),
        plain: !splat && !keywords.has("routes"),
        prefix: prefixNode ? plainString(prefixNode, constants) : undefined,
        firstArg: exprOf(positional[0] ?? keywords.get("app")),
        client: clientBuild(a.right, moduleCalls, constants)
      });
    }
    info.moduleSkipped ||= moduleMarks.some((m) => isSkipMark(m, skipAliases));
    const slash = new Set<string>();
    readParametrize(moduleMarks, info.overridden, slash);

    const readFunction = (def: Node, decorators: Node[], conditional: boolean): void => {
      const name = def.childForFieldName("name")?.text;
      if (!name) return;
      info.definitions.add(name);
      info.functionDefs.set(name, (info.functionDefs.get(name) ?? 0) + 1);
      for (const dec of decorators) {
        const call = decoratorExpr(dec);
        const f = call?.type === "call" ? exprOf(call.childForFieldName("function")) : null;
        if (f?.kind !== "attr" || (!VERBS.has(f.attr) && !MULTI_METHOD.has(f.attr))) continue;
        const { positional, keywords, splat } = callArgs(call!);
        let methods = VERBS.has(f.attr) ? [f.attr.toUpperCase()] : ["GET"];
        const m = keywords.get("methods");
        if (MULTI_METHOD.has(f.attr) && m) {
          const list = named(m).map((x) => plainString(x));
          methods = list.every((x): x is string => x !== null) ? list.map((x) => x.toUpperCase()) : [];
        }
        info.routes.push({ owner: f.base, methods, path: splat ? null : plainString(positional[0] ?? keywords.get("path") ?? keywords.get("rule"), constants), handler: name, line: dec.startPosition.row + 1, conditional });
      }
      const fx = fixtureName(decorators);
      const f = fx ? readFixture(def, fx.name, false, ctx) : null;
      if (f) addTo(info.fixtures, f.name, { ...f, conditional });
      const t = fx ? null : readTest(def, undefined, [...decorators.map(decoratorExpr), ...moduleMarks], ctx);
      if (t) keepLast(info.tests, t);
    };
    const readClass = (cls: Node, decorators: Node[]): void => {
      const cname = cls.childForFieldName("name")?.text;
      if (!cname) return;
      info.definitions.add(cname);
      const ci: ClassInfo = { bases: named(cls.childForFieldName("superclasses")).map((b) => (b.type === "keyword_argument" ? "" : b.text)).filter(Boolean), fixtures: new Map(), otherNames: new Set() };
      const classMarks: Array<Node | null> = decorators.map(decoratorExpr);
      let collected = cname.startsWith("Test");
      const methods: Array<{ def: Node; decorators: Node[] }> = [];
      for (const m of named(cls.childForFieldName("body"))) {
        const def = m.type === "decorated_definition" ? m.childForFieldName("definition") : m;
        if (def?.type === "function_definition") {
          if (def.childForFieldName("name")?.text === "__init__") collected = false;
          methods.push({ def, decorators: m.type === "decorated_definition" ? named(m).filter((c) => c.type === "decorator") : [] });
          continue;
        }
        const a = m.type === "expression_statement" && named(m)[0]?.type === "assignment" ? named(m)[0]! : null;
        const left = a?.childForFieldName("left")?.text;
        const right = a ? stripAwait(a.childForFieldName("right")) : null;
        if (left === "pytestmark") classMarks.push(right);
        else if (left === "__test__" && right?.type === "false") collected = false;
        else for (const n of bindScope(m).scope.counts.keys()) ci.otherNames.add(n);
      }
      for (const { def, decorators: ds } of methods) {
        const fx = fixtureName(ds);
        const f = fx ? readFixture(def, fx.name, true, ctx) : null;
        if (f) addTo(ci.fixtures, f.name, f);
        const t = !fx && collected ? readTest(def, cname, [...ds.map(decoratorExpr), ...classMarks, ...moduleMarks], ctx) : null;
        if (t) keepLast(info.tests, t);
      }
      // A class defined twice keeps its last body only.
      if (info.classes.has(cname)) info.tests = info.tests.filter((t) => t.className !== cname);
      info.classes.set(cname, ci);
    };
    for (const { node: st, conditional } of statements) {
      if (st.type === "import_from_statement") {
        const mod = moduleName(st.childForFieldName("module_name"));
        if (mod && named(st).some((c) => c.type === "wildcard_import")) info.starImports.push({ module: mod, line: st.startPosition.row + 1 });
      } else if (st.type === "expression_statement" && named(st)[0]?.type === "call") {
        const call = named(st)[0]!;
        const f = exprOf(call.childForFieldName("function"));
        const { positional, keywords } = callArgs(call);
        if (/(^|\.)skip$/.test(calleeText(call)) && keywords.get("allow_module_level")?.text === "True") info.moduleSkipped = true;
        if (f?.kind !== "attr" || !isRegistration(call, f.attr)) continue;
        const mount = f.attr === "mount";
        const prefixNode = mount ? (positional[0] ?? keywords.get("path")) : (keywords.get("prefix") ?? keywords.get("url_prefix"));
        info.mounts.push({
          owner: f.base,
          method: f.attr,
          target: exprOf(mount ? (positional[1] ?? keywords.get("app")) : (positional[0] ?? keywords.get("router") ?? keywords.get("blueprint"))),
          prefix: prefixNode ? plainString(prefixNode, constants) : mount ? null : undefined,
          line: st.startPosition.row + 1,
          conditional
        });
      } else {
        const def = st.type === "decorated_definition" ? st.childForFieldName("definition") : st;
        const decorators = st.type === "decorated_definition" ? named(st).filter((c) => c.type === "decorator") : [];
        if (def?.type === "function_definition") readFunction(def, decorators, conditional);
        else if (def?.type === "class_definition") readClass(def, decorators);
      }
    }
    return info;
  });
}

/** Two tests of one name in one scope: only the last one exists. */
function keepLast(tests: TestInfo[], t: TestInfo): void {
  const i = tests.findIndex((x) => x.name === t.name && x.className === t.className);
  if (i >= 0) tests.splice(i, 1);
  tests.push(t);
}

/** Record how every module name, and every parameter of a module function or `__init__`, is used. */
function readUses(root: Node, info: PyFileInfo): void {
  interface Frame {
    bound: Set<string>;
    params: Set<string>;
    fn: FunctionInfo | null;
    within: string;
  }
  const record = (id: Node, frames: Frame[]): void => {
    const name = id.text;
    const within = frames[0]?.within;
    const at = { line: id.startPosition.row + 1, ...(within ? { within } : {}) };
    const use: Use = { ...classifyUse(id), ...at };
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i]!;
      if (f.params.has(name)) {
        // Used by its own function, or by one nested in it.
        if (f.fn) addTo(f.fn.uses, name, use);
        return;
      }
      if (f.bound.has(name)) return;
    }
    addTo(info.uses, name, use);
    const p = id.parent;
    if (p?.type === "attribute") addTo(info.attrUses, `${name}.${p.childForFieldName("attribute")?.text ?? ""}`, { ...classifyUse(p), ...at });
  };
  const enter = (fn: Node, frames: Frame[], className: string | undefined): void => {
    const body = fn.childForFieldName("body");
    const { all } = fn.type === "lambda" ? { all: named(fn.childForFieldName("parameters")).map((p) => p.childForFieldName("name")?.text ?? p.text) } : paramNames(fn);
    const name = fn.childForFieldName("name")?.text;
    const key = frames.length > 0 || !name ? null : className ? (name === "__init__" ? `${className}.__init__` : null) : name;
    const { scope, globals } = body && fn.type !== "lambda" ? bindScope(body) : { scope: { counts: new Map<string, number>() }, globals: new Set<string>() };
    const fi: FunctionInfo | null = key ? { params: all, uses: new Map() } : null;
    if (fi) info.functions.set(key!, fi);
    // A parameter bound again in the body is no longer only what the caller passed.
    for (const p of all) if (fi && scope.counts.has(p)) addTo(fi.uses, p, { kind: "unknown", front: true, line: 0 });
    for (const g of globals) info.scope.counts.set(g, (info.scope.counts.get(g) ?? 0) + 1);
    const frame: Frame = { bound: new Set([...scope.counts.keys()].filter((n) => !globals.has(n))), params: new Set(all), fn: fi, within: className ?? name ?? "" };
    for (const p of named(fn.childForFieldName("parameters"))) {
      const d = p.childForFieldName("value");
      if (d) visit(d, frames, undefined);
    }
    if (body) visit(body, [...frames, frame], undefined);
  };
  const visit = (node: Node, frames: Frame[], className: string | undefined): void => {
    switch (node.type) {
      case "identifier":
        record(node, frames);
        return;
      case "import_statement":
      case "import_from_statement": {
        const mod = moduleName(node.childForFieldName("module_name"));
        if (mod) info.loads.push(mod);
        for (const c of named(node)) {
          const full = c.type === "aliased_import" ? c.childForFieldName("name")?.text : c.type === "dotted_name" ? c.text : undefined;
          if (full) info.loads.push(mod ? (mod.endsWith(".") ? `${mod}${full}` : `${mod}.${full}`) : full);
        }
        return;
      }
      case "type":
      case "global_statement":
      case "nonlocal_statement":
      case "comment":
      case "string_content":
        return;
      case "function_definition":
      case "lambda":
        enter(node, frames, className);
        return;
      case "class_definition": {
        for (const b of named(node.childForFieldName("superclasses"))) visit(b, frames, undefined);
        const body = node.childForFieldName("body");
        for (const m of named(body)) visit(m, frames, frames.length === 0 ? node.childForFieldName("name")?.text : undefined);
        return;
      }
      case "decorated_definition":
        for (const c of named(node)) visit(c, frames, c.type === "function_definition" ? className : undefined);
        return;
      case "attribute": {
        const o = node.childForFieldName("object");
        if (o) visit(o, frames, undefined);
        return;
      }
      case "keyword_argument": {
        const v = node.childForFieldName("value");
        if (v) visit(v, frames, undefined);
        return;
      }
      case "assignment":
      case "augmented_assignment":
      case "for_statement":
      case "for_in_clause":
      case "named_expression": {
        const target = node.childForFieldName(node.type === "named_expression" ? "name" : "left");
        for (const c of named(node)) {
          if (c.id !== target?.id) visit(c, frames, undefined);
          else if (c.type !== "identifier") visitTargets(c, frames);
        }
        return;
      }
      case "as_pattern":
        for (const c of named(node)) if (c.type !== "as_pattern_target") visit(c, frames, undefined);
        return;
      default:
        if (COMPREHENSIONS.has(node.type)) {
          for (const c of named(node)) visit(c, frames, undefined);
          return;
        }
        for (const c of named(node)) visit(c, frames, undefined);
    }
  };
  /** In `a.b = …` and `a[b] = …` the names `a` and `b` are used, not bound. */
  const visitTargets = (n: Node, frames: Frame[]): void => {
    if (n.type === "identifier") return;
    if (n.type === "attribute" || n.type === "subscript") visit(n, frames, undefined);
    else for (const c of named(n)) visitTargets(c, frames);
  };
  visit(root, [], undefined);
}
