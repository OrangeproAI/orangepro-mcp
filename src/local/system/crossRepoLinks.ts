import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { literalText, pathMatches, requestSegments } from "../analyze/routeLinks.js";

// Static links between repositories of one system, stage 1: a JavaScript or TypeScript test in
// one repository that sends an HTTP request to a path, and the API route of that path that
// another repository serves. The path is matched by the same matcher static route linking uses
// inside one repository (../analyze/routeLinks.ts), so there is one matcher.
//
// A link is a static reading: the request names that route. It is never evidence that the test
// would catch a break, and it follows HTTP only: a call made another way (gRPC, a queue) is not
// drawn, and the report says so.

export interface SystemRoute {
  repository: string;
  file: string;
  /** `:name` for one segment, `*` for the rest. */
  path: string;
  /** Lower-case verbs, or `all` when the file handles every method. */
  methods: string[];
}

export interface SystemRequest {
  repository: string;
  file: string;
  line: number;
  method: string;
  path: string | null;
  to: { repository: string; file: string; route: string } | null;
  why: "linked" | "no_route" | "several_routes" | "path_not_literal" | "absolute_url";
}

export interface CrossRepoLinks {
  routes: SystemRoute[];
  requests: SystemRequest[];
  counts: { requests: number; linked: number; no_route: number; several_routes: number; path_not_literal: number; absolute_url: number };
  /** Per repository: how many of its routes a test requests. */
  reached: Record<string, { routes: number; requested: number }>;
}

const SOURCE = /\.[cm]?[jt]sx?$/i;
const TEST_FILE = /(?:\.(?:cy|spec|test|e2e)\.[cm]?[jt]sx?$)|(?:^|\/)(?:cypress|e2e|tests?|__tests__|integration)\//i;
const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "vendor"]);
const VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const CLIENTS = new Set(["axios", "request", "got", "ky", "http", "api", "client", "agent", "superagent"]);

function walk(root: string, dir = ""): string[] {
  const out: string[] = [];
  const abs = join(root, dir);
  if (!existsSync(abs)) return out;
  for (const name of readdirSync(abs).sort()) {
    if (SKIP.has(name)) continue;
    const rel = dir ? `${dir}/${name}` : name;
    const stat = lstatSync(join(root, rel));
    if (stat.isDirectory()) out.push(...walk(root, rel));
    else if (stat.isFile() && SOURCE.test(name) && stat.size <= 1024 * 1024) out.push(rel);
  }
  return out;
}

/** File-system API routes: a file under `pages/api` (one file, every method) and a `route` file under `app` (one export per method). */
export function fileSystemRoutes(repository: string, root: string, files: string[] = walk(root)): SystemRoute[] {
  const routes: SystemRoute[] = [];
  const segment = (part: string): string | null => {
    if (/^\(.*\)$/.test(part)) return null;
    const rest = /^\[\[?\.\.\.(.+?)\]?\]$/.exec(part);
    if (rest) return "*";
    const one = /^\[(.+)\]$/.exec(part);
    return one ? `:${one[1]}` : part;
  };
  for (const file of files) {
    const pages = /^(?:src\/)?pages\/(api(?:\/.*)?)\.[cm]?[jt]sx?$/i.exec(file);
    if (pages) {
      const parts = pages[1]!.split("/").filter((part, i, all) => !(i === all.length - 1 && part === "index"));
      routes.push({ repository, file, path: `/${parts.map(segment).filter((part) => part !== null).join("/")}`, methods: ["all"] });
      continue;
    }
    const app = /^(?:src\/)?app\/(.*\/)?route\.[cm]?[jt]s$/i.exec(file);
    if (app) {
      const text = readFileSync(join(root, file), "utf8");
      const methods = [...new Set([...text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)].map((match) => match[1]!.toLowerCase()))];
      const parts = (app[1] ?? "").split("/").filter(Boolean);
      if (methods.length > 0) routes.push({ repository, file, path: `/${parts.map(segment).filter((part) => part !== null).join("/")}`, methods });
    }
  }
  return routes;
}

function scriptKind(rel: string): ts.ScriptKind {
  if (/\.tsx$/i.test(rel)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(rel)) return ts.ScriptKind.JSX;
  if (/\.[cm]?ts$/i.test(rel)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/** The HTTP requests a test file writes: `cy.request(…)`, `fetch(…)`, and a known client's verb call. */
export function requestsIn(repository: string, file: string, text: string): Array<Pick<SystemRequest, "repository" | "file" | "line" | "method"> & { url: ts.Expression | null }> {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  // A constant declared in the file with a plain string stands for that string.
  const constants = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (literalText(node.initializer) !== null || ts.isTemplateExpression(node.initializer))) {
      if (ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0) constants.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const resolveUrl = (node: ts.Expression | undefined): ts.Expression | null => {
    if (!node) return null;
    if (ts.isIdentifier(node)) return constants.get(node.text) ?? null;
    return node;
  };
  const verbOf = (node: ts.Expression | undefined): string | null => {
    const text = literalText(node);
    return text !== null && VERBS.has(text.toLowerCase()) ? text.toLowerCase() : null;
  };
  const out: ReturnType<typeof requestsIn> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let kind: "request" | "fetch" | "verb" | null = null;
      let verb: string | null = null;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        const owner = callee.expression.text;
        const member = callee.name.text.toLowerCase();
        if (owner === "cy" && member === "request") kind = "request";
        else if (CLIENTS.has(owner) && member === "request") kind = "request";
        else if (CLIENTS.has(owner) && VERBS.has(member)) {
          kind = "verb";
          verb = member;
        }
      } else if (ts.isIdentifier(callee) && callee.text === "fetch") kind = "fetch";
      if (kind) {
        const [first, second] = node.arguments;
        let method = verb ?? "get";
        let url: ts.Expression | null = null;
        if (first && ts.isObjectLiteralExpression(first)) {
          for (const prop of first.properties) {
            if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) continue;
            if (prop.name.text === "url") url = resolveUrl(prop.initializer);
            if (prop.name.text === "method") method = verbOf(prop.initializer) ?? method;
          }
        } else if (kind === "request" && verbOf(first) && second) {
          method = verbOf(first)!;
          url = resolveUrl(second);
        } else {
          url = resolveUrl(first);
          if (second && ts.isObjectLiteralExpression(second)) {
            for (const prop of second.properties) {
              if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === "method") method = verbOf(prop.initializer) ?? method;
            }
          }
        }
        out.push({ repository, file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, method, url });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * Links each request a test repository's tests write to the one route of that method and path
 * that another repository serves. Exactly one match links; none, or several, are counted.
 */
export function crossRepoLinks(input: { tests: { repository: string; root: string }; services: Array<{ repository: string; root: string }> }): CrossRepoLinks {
  const routes = input.services.filter((service) => service.repository !== input.tests.repository).flatMap((service) => fileSystemRoutes(service.repository, service.root));
  const requests: SystemRequest[] = [];
  for (const file of walk(input.tests.root).filter((rel) => TEST_FILE.test(rel))) {
    for (const request of requestsIn(input.tests.repository, file, readFileSync(join(input.tests.root, file), "utf8"))) {
      const base = { repository: request.repository, file: request.file, line: request.line, method: request.method };
      const literal = request.url ? literalText(request.url) : null;
      if (literal !== null && /^[a-z]+:\/\//i.test(literal)) {
        requests.push({ ...base, path: literal, to: null, why: "absolute_url" });
        continue;
      }
      const segments = request.url ? requestSegments(request.url) : null;
      if (!segments) {
        requests.push({ ...base, path: null, to: null, why: "path_not_literal" });
        continue;
      }
      const path = `/${segments.map((part) => part ?? ":value").join("/")}`;
      const matches = routes.filter((route) => (route.methods.includes("all") || route.methods.includes(request.method)) && pathMatches(route.path, segments));
      if (matches.length === 1) requests.push({ ...base, path, to: { repository: matches[0]!.repository, file: matches[0]!.file, route: matches[0]!.path }, why: "linked" });
      else requests.push({ ...base, path, to: null, why: matches.length === 0 ? "no_route" : "several_routes" });
    }
  }
  const count = (why: SystemRequest["why"]): number => requests.filter((request) => request.why === why).length;
  const reached: CrossRepoLinks["reached"] = {};
  for (const service of input.services) {
    if (service.repository === input.tests.repository) continue;
    const own = routes.filter((route) => route.repository === service.repository);
    reached[service.repository] = { routes: own.length, requested: own.filter((route) => requests.some((request) => request.to?.repository === route.repository && request.to.file === route.file)).length };
  }
  return { routes, requests, counts: { requests: requests.length, linked: count("linked"), no_route: count("no_route"), several_routes: count("several_routes"), path_not_literal: count("path_not_literal"), absolute_url: count("absolute_url") }, reached };
}

/** The sentence a report gives for the static path from the tests to one repository. */
export function staticPathSentence(links: CrossRepoLinks, repository: string): string {
  const own = links.reached[repository];
  if (own && own.requested > 0) return `Static path from the tests: ${own.requested} of this repository's ${own.routes} HTTP route(s) are requested by a test.`;
  if (own && own.routes > 0) return `Static path from the tests: none of this repository's ${own.routes} HTTP route(s) is requested by a test.`;
  return "Static path from the tests: not followed. This repository serves no HTTP route a test requests, and only JavaScript HTTP requests between repositories are followed (other calls, such as gRPC, are not). Whether the tests reach the function is shown by the run.";
}
