import type { RouteLinkCounts } from "./routeLinks.js";
import { readPythonFile, type ClientBuild, type Expr, type FixtureInfo, type ImportBinding, type PyFileInfo, type Scope, type Seg, type TestInfo, type Use } from "./pyRouteRead.js";

/**
 * Static route linking for Python (SC-02): a test that sends a request through an HTTP test client to
 * the repository's own application is linked to the function that route runs.
 *
 * - Routes are read by shape, naming no framework: a module-level function decorated
 *   `@<r>.<verb>(path, …)`, `@<r>.route(path, methods=[…])` or `@<r>.api_route(path, methods=[…])`,
 *   where `<r>` is a module variable built by a class. `include_router(<router>, prefix=…)`,
 *   `register_blueprint(<blueprint>, url_prefix=…)` (which replaces the blueprint's own prefix) and
 *   `mount(path, <app>)` join prefixes.
 * - Every use of the application and of each router it includes, in every file, is checked against the
 *   uses the reader knows add no route (pyRouteRead.ts). One it does not know could add a route that
 *   answers first. Where the first registered route wins (Starlette), it blocks only routes registered
 *   after it; where it is the most specific one (Flask), it blocks all of them. An application not
 *   built by a library class (a factory's result) links nothing.
 * - The client is traced, never matched by path alone: a call to a class named `…Client` the repository
 *   does not define, given the application directly, as `app=`, or inside its transport. It reaches the
 *   test as a pytest fixture (found as pytest finds it), built in the test, or as a module variable of
 *   the test file. The application reaches the client through imports, fixtures, or a wrapper class
 *   (`app = Wrapper(inner)`), which is followed to what it wraps.
 * - A name bound twice, changed, shadowed or parametrized is unclear, and unclear links nothing.
 * - A value inside an f-string path stands for one path segment, as in the JavaScript route links: it
 *   matches a parameter, never a literal segment. A trailing slash must agree.
 * - Exactly one route (method and path) links its handler, and only if nothing unreadable could answer
 *   first. None or several are counted. Tests that are skipped or never collected link nothing.
 *
 * A route link is Linked evidence (a test reaches this function), never proof.
 */

export interface PyRouteLinkFile {
  rel: string;
  role: "test" | "source";
}

export interface PyRouteLink {
  testRel: string;
  symId: string;
  method: string;
  path: string;
  via: string;
  site: string;
}

const MAX_DEPTH = 8;
/** Cheap text checks: a repository without both shapes has nothing to link. */
const ROUTE_TEXT = /@\s*\w+\.(?:get|post|put|patch|delete|head|options|route|api_route)\s*\(/;
const CLIENT_TEXT = /Client\s*\(/;
/** In a file that cannot be parsed, any of these could have added a route to some application. */
const REGISTERS_TEXT = /\.(?:include_router|register_blueprint|mount|add_api_route|add_route|add_url_rule|route|api_route)\s*\(/;

interface AppRef {
  file: string;
  name: string;
}

/** Registration order inside one application: line numbers, outermost include first. */
type Order = number[];

interface ResolvedRoute {
  method: string;
  parts: string[];
  slash: boolean;
  path: string;
  file: string;
  handler: string;
  conditional: boolean;
  order: Order;
  /** Every table on the way registers in first-match order (Starlette), not most-specific (Flask). */
  ordered: boolean;
}

/** Something under `under` that answers requests the reader cannot see into. */
interface Block {
  under: string[];
  order: Order;
  always: boolean; // order does not protect earlier routes
}

interface RouteTable {
  routes: ResolvedRoute[];
  blocks: Block[];
  unclear: boolean;
}

type Match = "yes" | "maybe" | "no";

function segmentMatch(part: string, seg: Seg): Match {
  const starlette = part.match(/^\{[^{}:]+(?::([^{}]+))?\}$/);
  const flask = part.match(/^<(?:([^<>:]+):)?[^<>:]+>$/);
  const converter = starlette ? (starlette[1] ?? "str") : flask ? (flask[1] ?? "str") : null;
  if (converter === null) return /[{}<>]/.test(part) ? "maybe" : seg === part ? "yes" : "no";
  const fits: Record<string, RegExp> = {
    str: /./,
    string: /./,
    int: /^\d+$/,
    float: /^\d+(\.\d+)?$/,
    uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  };
  const re = fits[converter];
  return !re ? "maybe" : seg === null || re.test(seg) ? "yes" : "no";
}

const isCatchAll = (p: string): boolean => /\{[^{}]*:path\}|<path:[^<>]*>/.test(p);

function pathMatch(r: ResolvedRoute, segs: Seg[], slash: boolean): Match {
  const at = r.parts.findIndex(isCatchAll);
  const fixed = at < 0 ? r.parts : r.parts.slice(0, at);
  if (at < 0 ? segs.length !== fixed.length : segs.length < at) return "no";
  let result: Match = "yes";
  for (let i = 0; i < fixed.length; i++) {
    const m = segmentMatch(fixed[i]!, segs[i]!);
    if (m === "no") return "no";
    if (m === "maybe") result = "maybe";
  }
  if (at >= 0) return at === r.parts.length - 1 && /^(\{[^{}]*:path\}|<path:[^<>]*>)$/.test(r.parts[at]!) && segs.length > at ? result : "maybe";
  // `/x` and `/x/` differ: the server answers one with a redirect a client may not follow.
  return r.slash === slash || fixed.length === 0 ? result : "maybe";
}

function after(a: Order, b: Order): boolean {
  for (let i = 0; i < b.length; i++) {
    if (a[i] === undefined) return false;
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false; // inside b itself: what was mounted there, not something behind it
}

const joinPath = (...parts: string[]): string[] => parts.join("/").split("/").filter(Boolean);

function dirOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

function memo<T>(fn: (key: string) => T): (key: string) => T {
  const cache = new Map<string, T>();
  return (key) => {
    if (!cache.has(key)) cache.set(key, fn(key));
    return cache.get(key)!;
  };
}

export function computePythonRouteLinks(input: {
  files: PyRouteLinkFile[];
  symbols: Set<string>;
  read: (rel: string) => string | null;
}): { links: PyRouteLink[]; counts: RouteLinkCounts } {
  const counts: RouteLinkCounts = { routes: 0, unknown_routes: 0, unknown_mounts: 0, requests: 0, linked_requests: 0, links: 0, no_route: 0, several_routes: 0, app_not_traced: 0, handler_not_mapped: 0 };
  const done = (links: PyRouteLink[]): { links: PyRouteLink[]; counts: RouteLinkCounts } => ({ links, counts: { ...counts, links: links.length } });

  const texts: Array<{ file: PyRouteLinkFile; text: string }> = [];
  for (const file of input.files) {
    const text = /\.py$/i.test(file.rel) ? input.read(file.rel) : null;
    if (text !== null) texts.push({ file, text });
  }
  if (!texts.some((t) => ROUTE_TEXT.test(t.text)) || !texts.some((t) => CLIENT_TEXT.test(t.text))) return done([]);

  const infos = new Map<string, PyFileInfo>();
  let unreadRegistration = false;
  for (const { file, text } of texts) {
    try {
      const info = readPythonFile(file.rel, file.role, text);
      if (!info) return done([]); // the grammar is not loaded
      infos.set(file.rel, info);
    } catch {
      if (REGISTERS_TEXT.test(text)) unreadRegistration = true;
    }
  }

  // ---- Modules and names

  const moduleToFiles = new Map<string, Set<string>>();
  for (const { file } of texts) {
    const noExt = file.rel.replace(/\.py$/i, "");
    const parts = (noExt.endsWith("/__init__") ? noExt.slice(0, -"/__init__".length) : noExt).split("/");
    for (let i = 0; i < parts.length; i++) {
      const mod = parts.slice(i).join(".");
      const set = moduleToFiles.get(mod);
      if (set) set.add(file.rel);
      else moduleToFiles.set(mod, new Set([file.rel]));
    }
  }
  const known = new Set(texts.map((t) => t.file.rel));
  const moduleFile = (fromRel: string, mod: string): string | null => {
    const dots = mod.match(/^\.+/)?.[0].length ?? 0;
    if (dots === 0) {
      const set = moduleToFiles.get(mod);
      return set?.size === 1 ? [...set][0]! : null;
    }
    const base = dirOf(fromRel).split("/").filter(Boolean);
    if (dots - 1 > base.length) return null;
    const parts = base.slice(0, base.length - dots + 1).concat(mod.slice(dots).split(".").filter(Boolean));
    return [`${parts.join("/")}.py`, [...parts, "__init__.py"].join("/")].find((f) => known.has(f)) ?? null;
  };
  /** The repository may hold this module: it resolves, or several files could be it. */
  const inRepository = (fromRel: string, mod: string): boolean => mod.startsWith(".") || (moduleToFiles.get(mod)?.size ?? 0) > 0;
  const child = (mod: string, name: string): string => (mod.endsWith(".") ? `${mod}${name}` : `${mod}.${name}`);

  /** A star import of this module could bring the name: not private, and in `__all__` when there is one. */
  const starBrings = (file: string, name: string): boolean => {
    const exports = infos.get(file)?.exports ?? "unreadable";
    return exports === "unreadable" || (exports === "all" ? !name.startsWith("_") : exports.has(name));
  };
  /** A module offers this name: it binds it, or takes it from a star import. */
  const offers = memo((key: string): boolean => {
    const [file, name] = key.split("|") as [string, string];
    const seen = new Set<string>();
    const look = (f: string): boolean => {
      if (seen.has(f)) return false;
      seen.add(f);
      const info = infos.get(f);
      if (!info) return true; // unreadable: it might
      return info.scope.counts.has(name) || info.fixtures.has(name) || info.starImports.some((s) => offersStar(f, s.module, name, look));
    };
    return look(file);
  });
  const offersStar = (from: string, mod: string, name: string, look = (f: string): boolean => offers(`${f}|${name}`)): boolean => {
    const f = moduleFile(from, mod);
    return f ? starBrings(f, name) && look(f) : inRepository(from, mod);
  };
  /** A star import further down the file binds the name again. */
  const reboundByStar = (info: PyFileInfo, name: string, line: number): boolean =>
    info.starImports.some((s) => s.line > line && offersStar(info.rel, s.module, name));

  type Target = { kind: "var"; ref: AppRef } | { kind: "module"; file: string } | null;
  const resolveImport = (file: string, b: ImportBinding, depth: number): Target => {
    if (b.name === undefined) {
      const f = moduleFile(file, b.module);
      return f ? { kind: "module", file: f } : null;
    }
    const target = moduleFile(file, b.module);
    if (target && offers(`${target}|${b.name}`)) return resolveName(target, b.name, depth + 1);
    const sub = moduleFile(file, child(b.module, b.name));
    return sub ? { kind: "module", file: sub } : null;
  };
  const resolveName = (file: string, name: string, depth = 0): Target => {
    const info = infos.get(file);
    if (!info || depth > MAX_DEPTH) return null;
    const bound = info.scope.counts.get(name) ?? 0;
    if (bound === 0) {
      // Only a star import can provide it, and only one may.
      const from = new Set(info.starImports.filter((s) => offersStar(file, s.module, name)).map((s) => moduleFile(file, s.module)));
      const only = from.size === 1 ? [...from][0] : null;
      return only ? resolveName(only, name, depth + 1) : null;
    }
    if (bound !== 1 || reboundByStar(info, name, info.bindLine.get(name) ?? 0)) return null;
    if (info.vars.has(name)) return { kind: "var", ref: { file, name } };
    const b = info.scope.imports.get(name);
    return b ? resolveImport(file, b, depth) : null;
  };
  /** A name or `module.name` as seen from a function's own scope, then its module. */
  const resolveExpr = (file: string, e: Expr, scope?: Scope): AppRef | null => {
    const lookup = (name: string): Target => {
      const n = scope?.counts.get(name) ?? 0;
      if (n === 0) return resolveName(file, name);
      const b = n === 1 ? scope!.imports.get(name) : undefined;
      return b ? resolveImport(file, b, 0) : null;
    };
    const t = lookup(e.kind === "name" ? e.name : e.base);
    if (e.kind === "name") return t?.kind === "var" ? t.ref : null;
    const inner = t?.kind === "module" ? resolveName(t.file, e.attr) : null;
    return inner?.kind === "var" ? inner.ref : null;
  };

  /** Where a called function or class is defined: a repository file, outside it, or not known. */
  type Definition = { file: string; name: string } | "outside" | "unknown";
  const definitionOf = (file: string, callee: Expr | null, scope?: Scope, depth = 0): Definition => {
    const info = infos.get(file);
    if (!callee || !info || depth > MAX_DEPTH) return "unknown";
    const root = callee.kind === "name" ? callee.name : callee.base;
    const local = scope?.counts.get(root) ?? 0;
    const b = local > 0 ? scope!.imports.get(root) : info.scope.imports.get(root);
    if (local > 1 || (local === 0 && (info.scope.counts.get(root) ?? 0) > 1)) return "unknown";
    if (callee.kind === "attr") {
      if (!b) return "unknown"; // a method of some object
      const mod = b.name === undefined ? b.module : child(b.module, b.name);
      const f = moduleFile(file, mod);
      if (f) return definitionOf(f, { kind: "name", name: callee.attr }, undefined, depth + 1);
      // `from lib import Thing; Thing.method(app)` is outside when its module is.
      return inRepository(file, mod) || inRepository(file, b.module) ? "unknown" : "outside";
    }
    if (b) {
      const f = moduleFile(file, b.module);
      if (f && b.name !== undefined) return definitionOf(f, { kind: "name", name: b.name }, undefined, depth + 1);
      return f || inRepository(file, b.module) ? "unknown" : "outside";
    }
    if (local > 0) return "unknown";
    if (info.definitions.has(root)) return { file, name: root };
    if ((info.scope.counts.get(root) ?? 0) > 0) return "unknown";
    const stars = info.starImports.filter((s) => offersStar(file, s.module, root));
    if (stars.length > 0) {
      const f = stars.length === 1 ? moduleFile(file, stars[0]!.module) : null;
      return f ? definitionOf(f, callee, undefined, depth + 1) : "unknown";
    }
    return "outside"; // a builtin, or from a star import of a library
  };

  // ---- Is every use of an application understood?

  /** Files that see a variable under some name: by import, through a package, or by star import. */
  const importers = memo((key: string): Array<{ file: string; uses: Use[] }> => {
    const [file, name] = key.split("#") as [string, string];
    const out: Array<{ file: string; uses: Use[] }> = [];
    const same = (t: Target): boolean => t?.kind === "var" && t.ref.file === file && t.ref.name === name;
    for (const info of infos.values()) {
      if (info.rel === file) continue;
      for (const [local, b] of info.scope.imports) {
        if (b.name !== undefined ? same(resolveImport(info.rel, b, 0)) : false) out.push({ file: info.rel, uses: info.uses.get(local) ?? [] });
        const mod = info.attrUses.has(`${local}.${name}`) ? resolveImport(info.rel, b, 0) : null;
        if (mod?.kind === "module" && same(resolveName(mod.file, name))) out.push({ file: info.rel, uses: info.attrUses.get(`${local}.${name}`)! });
      }
      if (!info.scope.counts.has(name) && info.uses.has(name) && info.starImports.length > 0 && same(resolveName(info.rel, name))) out.push({ file: info.rel, uses: info.uses.get(name)! });
    }
    return out;
  });
  /** 0: adds no route. 1: could add one, after those already there. 2: could put one anywhere. */
  type Effect = 0 | 1 | 2;
  const worst = (file: string, uses: Use[], depth: number, seen: Set<string>): Effect => uses.reduce<Effect>((w, u) => Math.max(w, effectOf(file, u, depth, seen)) as Effect, 0);
  const effectOf = (file: string, u: Use, depth: number, seen: Set<string>): Effect => {
    if (u.kind === "ok") return 0;
    if (u.kind === "unknown") return u.front ? 2 : 1;
    if (u.kind === "read") return 1;
    if (depth > MAX_DEPTH) return 2;
    const info = infos.get(file)!;
    if (u.kind === "alias") return info.scope.counts.get(u.name) === 1 && worst(file, info.uses.get(u.name) ?? [], depth + 1, seen) === 0 ? 0 : 2;
    const def = definitionOf(file, u.callee ?? (u.calleeRoot ? { kind: "name", name: u.calleeRoot } : null));
    if (def === "outside" || (def === "unknown" && info.role === "test" && u.callee === null)) {
      // A library given the application may keep it and take routes later: `api = Api(app); @api.route(…)`.
      const kept = u.assignedTo && info.role !== "test" ? (info.uses.get(u.assignedTo) ?? []) : [];
      return kept.every((k) => k.kind === "ok" || k.kind === "arg" || k.kind === "alias") ? 0 : 2;
    }
    if (def === "unknown") return 1;
    const target = infos.get(def.file)!;
    const isClass = target.classes.has(def.name);
    const fn = target.functions.get(isClass ? `${def.name}.__init__` : def.name);
    // A class of the repository that keeps the application is a wrapper (or a client): it passes requests on.
    if (!fn) return isClass && target.classes.get(def.name)!.bases.length === 0 ? 0 : 2;
    if (target.functionDefs.get(def.name) !== 1 && !isClass) return 2;
    const param = typeof u.slot === "string" ? u.slot : fn.params[isClass ? u.slot + 1 : u.slot];
    if (!param || !fn.params.includes(param)) return 2;
    const key = `${def.file}#${def.name}#${param}`;
    if (seen.has(key)) return 0;
    seen.add(key);
    return worst(def.file, fn.uses.get(param) ?? [], depth + 1, seen);
  };
  /** Files this one loads, directly or through others, before its own last line has run. */
  const loads = memo((file: string): Set<string> => {
    const out = new Set<string>();
    const stack = [file];
    while (stack.length > 0) {
      const f = stack.pop()!;
      for (const m of infos.get(f)?.loads ?? []) {
        const t = moduleFile(f, m);
        if (t && !out.has(t)) {
          out.add(t);
          stack.push(t);
        }
      }
    }
    return out;
  });
  const LAST = Number.MAX_SAFE_INTEGER;
  /**
   * Where something could add a route the reader does not see, in registration order (0: anywhere).
   * Null when the variable is not built by a library class with everything visible.
   */
  const unseen = memo((key: string): number[] | null => {
    const [file, name] = key.split("#") as [string, string];
    const info = infos.get(file)!;
    const v = info.vars.get(name);
    if (!v?.plain || !v.constructs || info.scope.counts.get(name) !== 1 || definitionOf(file, v.callee) !== "outside") return null;
    const out: number[] = [];
    for (const u of info.uses.get(name) ?? []) {
      const effect = u.kind === "read" ? 0 : effectOf(file, u, 0, new Set());
      if (effect === 0) continue;
      if (effect === 2) out.push(0);
      else if (u.within === undefined) out.push(u.line);
      else {
        // Inside a function: when the module calls it as it loads, else after it has loaded.
        const calls = (info.uses.get(u.within) ?? []).filter((c) => c.within === undefined).map((c) => c.line);
        out.push((info.uses.get(u.within) ?? []).some((c) => c.within !== undefined && c.within !== u.within) ? 0 : Math.min(LAST, ...calls));
      }
    }
    for (const i of importers(key)) {
      const effect = worst(i.file, i.uses, 0, new Set());
      if (effect > 0) out.push(effect === 2 || loads(file).has(i.file) ? 0 : LAST);
    }
    return out;
  });

  const registersOn = (ref: AppRef): boolean => {
    const info = infos.get(ref.file)!;
    return info.routes.some((r) => r.owner === ref.name) || info.mounts.some((m) => m.owner === ref.name);
  };
  /** Follow wrapper classes (`app = Wrapper(inner)`) to the variable routes are registered on. */
  const unwrap = (ref: AppRef, depth = 0): AppRef | null => {
    const info = infos.get(ref.file)!;
    const v = info.vars.get(ref.name);
    if (!v || depth > MAX_DEPTH || info.scope.counts.get(ref.name) !== 1) return null;
    if (registersOn(ref)) return ref;
    if (!v.constructs || !v.firstArg) return null;
    const inner = resolveExpr(ref.file, v.firstArg);
    return inner ? unwrap(inner, depth + 1) : null;
  };

  // ---- Route tables

  const tables = new Map<string, RouteTable>();
  const UNCLEAR: RouteTable = { routes: [], blocks: [], unclear: true };
  const tableOf = (ref: AppRef, path: string[]): RouteTable => {
    const key = `${ref.file}#${ref.name}`;
    const cached = tables.get(key);
    if (cached) return cached;
    const info = infos.get(ref.file)!;
    const v = info.vars.get(ref.name);
    const hidden = unseen(key);
    if (path.includes(key) || path.length > MAX_DEPTH || !v || v.prefix === null || !hidden) return UNCLEAR;
    const own = v.prefix ?? "";
    const table: RouteTable = { routes: [], blocks: [], unclear: false };
    // Flask picks the most specific rule, not the first: order protects nothing there.
    const ordered = !info.mounts.some((m) => m.owner === ref.name && m.method === "register_blueprint") && !info.routes.some((r) => r.owner === ref.name && /</.test(r.path ?? ""));
    for (const line of hidden) table.blocks.push({ under: [], order: [line], always: !ordered || line === 0 });
    for (const r of info.routes) {
      if (r.owner !== ref.name) continue;
      if (r.path === null || r.methods.length === 0) {
        table.blocks.push({ under: joinPath(own), order: [r.line], always: !ordered });
        continue;
      }
      const full = `${own}${r.path}`;
      const parts = joinPath(own, r.path);
      for (const method of r.methods) table.routes.push({ method, parts, slash: full.length > 1 && full.endsWith("/"), path: `/${parts.join("/")}`, file: ref.file, handler: r.handler, conditional: r.conditional, order: [r.line], ordered });
    }
    for (const m of info.mounts) {
      if (m.owner !== ref.name) continue;
      const order = [m.line];
      if (m.prefix === null) {
        table.blocks.push({ under: [], order, always: !ordered });
        continue;
      }
      const target = m.target ? resolveExpr(ref.file, m.target) : null;
      const inner = target && m.method === "mount" ? unwrap(target) : target;
      const sub = inner ? tableOf(inner, [...path, key]) : UNCLEAR;
      const replaces = m.method === "register_blueprint" && m.prefix !== undefined;
      const ownOfSub = replaces && inner ? joinPath(infos.get(inner.file)!.vars.get(inner.name)?.prefix ?? "").length : 0;
      const under = joinPath(own, m.prefix ?? "");
      // A mount answers everything under its path, found or not; an unreadable include could answer anything there.
      if (m.method === "mount" || sub.unclear) table.blocks.push({ under, order, always: !ordered });
      for (const b of sub.blocks) table.blocks.push({ under: [...under, ...b.under.slice(ownOfSub)], order: [...order, ...b.order], always: b.always || !ordered });
      for (const r of sub.routes) {
        // FastAPI copies a router's routes when it is included: later ones are not served.
        if (m.method !== "mount" && inner!.file === ref.file && r.order[0]! > m.line) continue;
        const parts = [...under, ...r.parts.slice(ownOfSub)];
        table.routes.push({ ...r, parts, path: `/${parts.join("/")}`, conditional: r.conditional || m.conditional, order: [...order, ...r.order], ordered: r.ordered && ordered });
      }
    }
    tables.set(key, table);
    return table;
  };

  for (const info of infos.values()) {
    if (info.role !== "source") continue;
    for (const r of info.routes) if (info.vars.has(r.owner)) counts[r.path === null || r.methods.length === 0 || info.vars.get(r.owner)!.prefix === null ? "unknown_routes" : "routes"]++;
    for (const m of info.mounts) if (info.vars.has(m.owner) && (m.prefix === null || !m.target)) counts.unknown_mounts++;
  }

  // ---- Fixtures, as pytest finds them: the test's class and its bases, its module, conftest.py files
  // upward, then plugins. "unclear" when two could win or one cannot be read.

  type FixtureHit = { fixture: FixtureInfo; file: string };
  type Lookup = FixtureHit | "unclear" | null;
  const moduleFixture = memo((key: string): Lookup => {
    const [file0, name0] = key.split("|") as [string, string];
    // One visit per file and name: a second way to the same fixture finds the same fixture.
    const seen = new Set<string>();
    const look = (file: string, name: string): Lookup => {
      const at = `${file}|${name}`;
      if (seen.has(at)) return null;
      seen.add(at);
      const info = infos.get(file);
      if (!info) return "unclear";
      if (info.fixtures.has("\u0000unreadable")) return "unclear";
      const own = info.fixtures.get(name);
      const b = info.scope.imports.get(name);
      const bound = info.scope.counts.get(own ? own[0]!.fn : name) ?? 0;
      if (own || bound > 0) {
        if ((own && own.length > 1) || bound > 1 || reboundByStar(info, name, info.bindLine.get(own ? own[0]!.fn : name) ?? 0)) return "unclear";
        if (own) return own[0]!.conditional ? "unclear" : { fixture: own[0]!, file };
        // Bound to something else: a fixture made by a call (`client = fixture(make)`) cannot be read.
        if (!b) return info.definitions.has(name) ? null : "unclear";
        const f = b.name !== undefined ? moduleFile(file, b.module) : null;
        return f ? look(f, b.name!) : inRepository(file, b.module) ? "unclear" : null;
      }
      let found: FixtureHit | null = null;
      for (const s of info.starImports) {
        const f = moduleFile(file, s.module);
        if (f && !starBrings(f, name)) continue;
        const got = f ? look(f, name) : inRepository(file, s.module) ? "unclear" : null;
        if (got === null) continue;
        if (got === "unclear" || (found && found.fixture !== got.fixture)) return "unclear";
        found = got;
      }
      return found;
    };
    return look(file0, name0);
  });
  const classFixture = (file: string, className: string, name: string, depth: number): Lookup => {
    const info = infos.get(file);
    const ci = info?.classes.get(className);
    if (!info || !ci || depth > MAX_DEPTH) return "unclear";
    const own = ci.fixtures.get(name);
    if (own) return own.length === 1 ? { fixture: own[0]!, file } : "unclear";
    if (ci.otherNames.has(name) || ci.fixtures.has("\u0000unreadable")) return "unclear";
    const found: Lookup[] = [];
    for (const base of ci.bases) {
      if (base === "object") continue;
      const def = definitionOf(file, /^\w+$/.test(base) ? { kind: "name", name: base } : null);
      const got = def === "unknown" || def === "outside" ? "unclear" : classFixture(def.file, def.name, name, depth + 1);
      if (got !== null) found.push(got);
    }
    // Python's own order for several bases is not worked out here: two answers are unclear.
    return found.length === 0 ? null : found.length === 1 ? found[0]! : "unclear";
  };
  const conftests = memo((testFile: string): string[] => {
    const out: string[] = [];
    for (let dir = dirOf(testFile); ; dir = dirOf(dir)) {
      const conf = dir ? `${dir}/conftest.py` : "conftest.py";
      if (known.has(conf) && conf !== testFile) out.push(conf);
      if (!dir) return out;
    }
  });
  const pluginsOf = memo((testFile: string): string[] => [testFile, ...conftests(testFile)].flatMap((f) => (infos.get(f)?.plugins ?? []).map((p) => moduleFile(f, p) ?? (p.startsWith("\u0000") || inRepository(f, p) ? "?" : ""))).filter(Boolean));
  const lookupFixture = (test: TestInfo, testFile: string, name: string): FixtureHit | null => {
    const info = infos.get(testFile)!;
    if ([test.overridden, info.overridden].some((o) => o.has(name) || o.has("*"))) return null;
    const c = test.className ? classFixture(testFile, test.className, name, 0) : null;
    if (c) return c === "unclear" ? null : c;
    for (const file of [testFile, ...conftests(testFile)]) {
      const got = moduleFixture(`${file}|${name}`);
      if (got) return got === "unclear" ? null : got;
    }
    let found: FixtureHit | null = null;
    for (const p of pluginsOf(testFile)) {
      const got = p === "?" ? "unclear" : moduleFixture(`${p}|${name}`);
      if (got === null) continue;
      if (got === "unclear" || (found && found.fixture !== got.fixture)) return null;
      found = got;
    }
    return found;
  };

  // ---- From a test's client to the application

  /** The application an expression stands for, in the scope (test or fixture) that uses it. */
  const appOf = (test: TestInfo, testFile: string, file: string, e: Expr, params: string[], scope: Scope | undefined, depth: number): AppRef | null => {
    const root = e.kind === "name" ? e.name : e.base;
    if (depth > MAX_DEPTH) return null;
    if (params.includes(root)) {
      if (e.kind !== "name" || scope?.counts.get(root) !== 1) return null;
      const fx = lookupFixture(test, testFile, root);
      if (!fx?.fixture.value || fx.fixture.params.includes(fx.fixture.name)) return null;
      return appOf(test, testFile, fx.file, fx.fixture.value, fx.fixture.params, fx.fixture.scope, depth + 1);
    }
    const ref = resolveExpr(file, e, scope);
    return ref ? unwrap(ref) : null;
  };
  type ClientApp = { app: AppRef | null; base: string | null; via: string };
  const built = (test: TestInfo, testFile: string, file: string, c: ClientBuild, params: string[], scope: Scope | undefined, via: string): ClientApp | undefined =>
    definitionOf(file, c.callee, scope) === "outside" ? { app: appOf(test, testFile, file, c.app, params, scope, 0), base: c.base, via } : undefined;
  const clientFixture = (test: TestInfo, testFile: string, name: string, depth: number): ClientApp | undefined => {
    const hit = depth > MAX_DEPTH ? null : lookupFixture(test, testFile, name);
    if (!hit || hit.fixture.skips) return undefined;
    const fx = hit.fixture;
    const via = `fixture ${name} (${hit.file}:${fx.line})`;
    if (fx.client) return built(test, testFile, hit.file, fx.client, fx.params, fx.scope, via);
    // A fixture that hands on another client fixture unchanged.
    if (fx.value?.kind !== "name" || !fx.params.includes(fx.value.name) || fx.value.name === name || fx.scope.counts.get(fx.value.name) !== 1) return undefined;
    const inner = clientFixture(test, testFile, fx.value.name, depth + 1);
    return inner && { ...inner, via: `${via} via ${inner.via}` };
  };
  const clientApp = (test: TestInfo, testFile: string, receiver: string): ClientApp | undefined => {
    const bound = test.scope.counts.get(receiver) ?? 0;
    if (bound > 1 || test.changed.has(receiver)) return undefined;
    if (test.params.includes(receiver)) return clientFixture(test, testFile, receiver, 0);
    if (bound === 1) {
      const c = test.clients.get(receiver);
      return c && built(test, testFile, testFile, c, test.params, test.scope, "client built in the test");
    }
    const info = infos.get(testFile)!;
    const v = info.scope.counts.get(receiver) === 1 && !reboundByStar(info, receiver, info.bindLine.get(receiver) ?? 0) ? info.vars.get(receiver) : undefined;
    // Set to point elsewhere somewhere in the file (`client.base_url = …`): not worked out.
    if (!v?.client || ["base_url", "app", "transport"].some((a) => info.attrUses.has(`${receiver}.${a}`))) return undefined;
    return built(test, testFile, testFile, v.client, [], undefined, "module client");
  };
  const skippedByFixture = (test: TestInfo, testFile: string): boolean => test.params.some((p) => lookupFixture(test, testFile, p)?.fixture.skips);

  const links = new Map<string, PyRouteLink>();
  for (const info of infos.values()) {
    if (info.role !== "test" || info.moduleSkipped) continue;
    for (const test of info.tests) {
      if (test.calls.length === 0 || skippedByFixture(test, info.rel)) continue;
      for (const call of test.calls) {
        const client = clientApp(test, info.rel, call.receiver);
        if (!client) continue;
        counts.requests++;
        const table = client.app && !unreadRegistration ? tableOf(client.app, []) : UNCLEAR;
        if (table.unclear) {
          counts.app_not_traced++;
          continue;
        }
        const segs = call.segments && client.base !== null ? [...joinPath(client.base), ...call.segments] : null;
        if (!segs) {
          counts.no_route++;
          continue;
        }
        const method = call.verb.toUpperCase();
        const hits = new Map<string, ResolvedRoute>();
        const maybes: ResolvedRoute[] = [];
        let unsure = false;
        for (const r of table.routes) {
          const m = r.method === method ? pathMatch(r, segs, call.slash) : "no";
          if (m === "yes" && !r.conditional) hits.set(`${r.file}#${r.handler} ${r.path}`, r);
          else if (m !== "no") {
            unsure = true;
            maybes.push(r);
          }
        }
        let r = [...hits.values()][0];
        // Item 66(a): where the first registered route answers (every table on the way is in first-match
        // order), several matches resolve to the earliest one, if nothing that might match comes before it.
        let firstRegistered = false;
        if (r && (hits.size > 1 || unsure)) {
          const all = [...hits.values()];
          const first = all.reduce((a, b) => (after(a.order, b.order) ? b : a));
          firstRegistered =
            [...all, ...maybes].every((x) => x.ordered) &&
            all.every((x) => x === first || after(x.order, first.order)) &&
            maybes.every((x) => after(x.order, first.order));
          if (firstRegistered) r = first;
        }
        if (!r) {
          counts[unsure ? "several_routes" : "no_route"]++;
          continue;
        }
        const under = (b: Block): boolean => b.under.length <= segs.length && b.under.every((p, i) => segs[i] === null || segmentMatch(p, segs[i]!) !== "no");
        const inside = (b: Block): boolean => b.order.every((x, i) => r.order[i] === x);
        const blocked = table.blocks.some((b) => under(b) && !inside(b) && (b.always || after(r.order, b.order)));
        if (((hits.size > 1 || unsure) && !firstRegistered) || blocked) {
          counts.several_routes++;
          continue;
        }
        const symId = `sym:${r.file}#${r.handler}`;
        // Two functions of one name in a file share a symbol: the link could show the wrong body.
        if (!input.symbols.has(symId) || infos.get(r.file)!.functionDefs.get(r.handler) !== 1) {
          counts.handler_not_mapped++;
          continue;
        }
        counts.linked_requests++;
        const key = `${info.rel}|${symId}`;
        if (!links.has(key)) links.set(key, { testRel: info.rel, symId, method: r.method, path: r.path, via: client.via, site: `${info.rel}:${call.line}` });
      }
    }
  }
  return done([...links.values()].sort((a, b) => (a.testRel + a.symId).localeCompare(b.testRel + b.symId)));
}

