import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { CandidateEdge, ConfirmationPartial, GraphEdge, GraphNode, LocalGraph, LOCAL_GRAPH_SCHEMA_VERSION, ManifestFileEntry, Provenance, SourceScope } from "../graph/ontology.js";
import { makeCandidateEdge, makeEdge, makeNode, makeProofEdges, makeTestCaseNode } from "../graph/factories.js";
import { sendsHttpRequests } from "./httpTests.js";
import { hashString } from "../util/hash.js";
import { slugify } from "../util/ids.js";
import { loadIgnore, walkFilesWithMeta } from "../util/walk.js";
import { AnalyzeFragment } from "../types.js";
import { buildImportGraph, wholeModuleExportName, WHOLE_MODULE_EXPORT, type GateMetrics } from "../resolve/importGraph.js";
import { walkBarrel } from "../resolve/barrelWalker.js";
import { resetResolverCaches, resolveImport } from "../resolve/resolver.js";
import { resetExportIndexCache } from "../resolve/exportIndex.js";
import { builtInRankExclusion, importRankExclusion } from "../score/rankEligibility.js";
import {
  baseName,
  extOf,
  GENERATED_CODE_REASON,
  isGeneratedCode,
  isNonProductPath,
  NON_PRODUCT_REASON,
  isTestSupportPath,
  languageOf,
  manifestKindOf,
  roleOf
} from "./classify.js";
import { classifyTestLayer } from "./testLayer.js";
import { detectFromPackageJson, detectFrameworksFromManifest, detectManifestPackage, frameworkFromConfig } from "./frameworks.js";
import { extractSymbolsWithMeta, extractTestNames, MAX_SYMBOLS_PER_FILE, type ExtractedSymbol, type SymbolExtraction } from "./symbols.js";
import { extractTreeSitterStructure, extractTreeSitterSymbols, treeSitterReady, treeSitterStatus, type TreeSitterStructure } from "./treeSitter/engine.js";
import { isTreeSitterLanguage } from "./treeSitter/languages.js";
import { conventionSibling, isConventionLanguage } from "./linkage/conventions.js";
import { isBoilerplateSymbol, BOILERPLATE_REASON, DATA_ONLY_CLASS_REASON, TYPE_DECLARATION_REASON, DOCUMENTED_PRIVATE_REASON, NOT_EXPORTED_REASON, TRIVIAL_BODY_REASON } from "./boilerplate.js";
import { entryFileReexports } from "./entryReexports.js";
import type { NotSupportedEntry } from "./exportShapes.js";
import { extractCalls, type RawCall } from "./callGraph.js";
import { buildStructuralClusters } from "./clustering.js";
import { applyRuntimeCoverage } from "./coverage.js";
import { ParseCache } from "./parseCache.js";
import { rankRiskGaps } from "../score/risk.js";
import { extractBehaviorContracts, type BehaviorContract } from "./behaviorContracts.js";
import { enumerateFlows } from "../flows/flowWalker.js";

/**
 * Symbol extraction router. Non-TS languages use the language-agnostic tree-sitter
 * AST when their grammar has been preloaded; TS/JS stay on the TypeScript compiler
 * path. The regex extractors in symbols.ts remain only as a fallback for the rare
 * case where a tree-sitter grammar failed to preload — they are never the primary
 * path.
 */
function extractFileSymbols(content: string, language: string): SymbolExtraction {
  if (isTreeSitterLanguage(language) && treeSitterReady(language)) {
    return extractTreeSitterSymbols(content, language);
  }
  return extractSymbolsWithMeta(content, language, { helpers: true });
}

/**
 * The extractor backend used for `language` RIGHT NOW — part of the parse-cache key
 * so a regex-fallback result (computed before a grammar was preloaded) can never be
 * served once tree-sitter becomes ready: the key flips `rx` -> `ts`, forcing a fresh
 * AST extraction instead of persisting a shallow denominator.
 */
function extractionBackend(language: string): string {
  if (!isTreeSitterLanguage(language)) return "tsc"; // TS/JS compiler path (or unextracted)
  return treeSitterReady(language) ? "ts" : "rx"; // tree-sitter AST vs regex fallback
}
import { ResolverCache } from "../resolve/resolverCache.js";
import { confirmationPartialLine } from "../score/coverage.js";
import { repoRootOf, resolveSpecifier, workspacePackages, type ConfirmCandidate } from "./confirm.js";
import { runConfirmerIsolated } from "./confirmIsolated.js";
import { computeRouteLinks, type RouteLinkCounts } from "./routeLinks.js";
import { computePythonRouteLinks } from "./pyRouteLinks.js";
import { reexportSpecifiers } from "./reexports.js";
import { ClassPairing } from "./classPairs.js";
import { computeReceiverLinks, RECEIVER_CANDIDATE_REASON_PREFIX, type ReceiverCounts } from "./receiverTyping.js";

const DETECTOR = "repo_analyzer";
// Global ceiling on extracted code symbols. A SINGLE counter shared across the walk,
// so a low value lets whichever language is walked first (e.g. a Go `server/`) eat the
// whole budget and STARVE later dirs (the React/TS `webapp/` extracted 0 symbols on
// Mattermost). Set high enough that a large multi-language monorepo extracts every
// language's behavior surface; the per-file cap (symbols.ts MAX_SYMBOLS_PER_FILE) and
// the file-scan cap still bound the work. Override with ORANGEPRO_MAX_SYMBOLS.
const MAX_TOTAL_SYMBOLS = 50000;
const MAX_INFERRED_SERVICES = 30;
const DEFAULT_CONFIRM_RISK_SYMBOLS = 500;
/**
 * High default ceiling on inferred behavior anchors — a pathological-run guard,
 * not a tuning knob. Scan-all is the default; ORANGEPRO_MAX_FLOWS lowers it only
 * to bound an accidental huge run.
 */
const DEFAULT_MAX_INFERRED_FLOWS = 50_000;

const BEHAVIOR_SURFACE_PATH_RE =
  /(^|\/)(api|apis|routes?|router|controllers?|handlers?|jobs?|workers?|queues?|processors?|resolvers?|commands?|cmd|webhooks?|listeners?|subscribers?|consumers?)(\/|$)/i;
const BEHAVIOR_SERVICE_PATH_RE = /(^|\/)(services?|svc)(\/|$)|(^|\/)[^/]*service\.[^.\/]+$/i;
const BEHAVIOR_SURFACE_FILE_RE =
  /(^|\/)[^/]*(api|controller|service|handler|resolver|processor|job|worker|queue|consumer|subscriber|listener|command|gateway|route|router)\.[^.\/]+$/i;
const BEHAVIOR_SURFACE_NAME_RE =
  /(^|[.#])(__init__|handle|handler|route|controller|service|resolver|processor|job|worker|queue|consumer|subscriber|listener|command|gateway|execute|process|consume|dispatch|schedule|upload|download|sync|checkout|charge|refund|capture|authorize|login|logout|register|find|search|list|create|update|delete|remove|archive|enable|disable|validate|get|add|sub|sum|total|save|load|render|run|main|root|child|mul|about|behavior)([A-Z0-9_]|$)/i;
const CLIENT_FACTORY_NAME_RE = /(^|[.#])get[A-Z0-9_].*Client$/;
const BEHAVIOR_OWNER_RE =
  /(Service|Controller|Resolver|Handler|Processor|Job|Worker|Queue|Consumer|Subscriber|Listener|Command|Gateway|Route|Router)$/;
const UTILITY_DIRECTORY_EXCLUDE_RE =
  /\/(utils?|helpers?|tools?|loaders?|dml|dal|orchestration|codemods?|oas|models?|migrations?|migration-scripts?|instrumentation|eslint-plugin)\//i;
const PRESENTATION_ASSET_PATH_RE = /\/(?:icons?|assets?)\//i;
const INFRA_METHOD_SUFFIX_RE =
  /^get[A-Z0-9_].*(Identifier|RegistrationKey|Config|Registry|Options|Settings|Path|Directory|TmpDir|Program|PackageManager|Command|Expression|Recommendation|CircularReferences|PivotTableName|PropertyName|PropertyKey|UnderlyingType|ComputedColumnRegistry|EntityOverrideRegistry|InverseRegistry|RelativeDate|SelectsAndRelations|SetDifference|ResolvedPlugins|Token|Scope|Module|Column|Pivot|Ttl|Timeout|Interval|Size|Limit|Offset|Prefix|Suffix|Pattern|Handler|Resource)$/;
const BUILD_BOOTSTRAP_PREFIX_RE =
  /^(load|build|compile)(Modules?|Routes?|Routers?|Plugins?|Config|Schema|Program|Package|Project|Files?|Commands?|Migrations?|Definitions?|Manifest|Artifacts?)([A-Z0-9_]|$)/;
// NOTE: the broad `.*Provider.*Service` clause was removed — it over-excluded FUNCTIONAL provider
// services (PaymentProviderService, TaxProviderService, FulfillmentProviderService,
// NotificationProviderService, AuthProviderService) that own real behaviors (capturePayment,
// getTaxLines, createFulfillment, ...). Genuine infra providers (CacheProviderService) are already
// caught by the `(Cache|...).*Service` clause. Add explicit infra prefixes here if a new infra
// provider is missed — never a `.*Provider.*` catch-all.
// QueryBuilder anchored at ^ matches QueryBuilder*Service (a query-builder is infra by definition,
// so ALL its methods — buildQuery/buildResponse/compileExpression/buildWhere/... — are plumbing) but
// NOT functional OrderBuilderService/QuoteService (they don't start with "QueryBuilder"). This is the
// owner-level fix for the buildQuery leak — strictly narrower than a forbidden `.*Builder.*Service`.
const INFRA_SERVICE_NAME_RE =
  /^(?:(InMemory|Redis|Pg|Mongo|Mikro|TypeOrm|Knex).*Service|(Cache|Caching|EventBus|JobScheduler|RemoteQuery|Index|Search|QueryBuilder).*Service)$/;
const FRAMEWORK_HOOK_METHOD_RE = /^__(joinerConfig|hooks|definition)$/;

/** Decision of the TS/JS export gate for one symbol that 0.2.58 does not count. */
interface ExportGate {
  counted: boolean;
  surfaceReason: string | null;
  publicApiEntry: boolean;
  /** Public because a library package's entry reaches its file through imports (and nothing else made it public). */
  libraryReach: boolean;
  /** Why it is not counted, most specific first. Empty when counted. */
  reasons: string[];
}

const LIBRARY_REACH_REASON = "Callable export reached through imports from a library package's public entry — countable library behavior.";
const APP_REACH_REASON = "Callable export reached through imports from a private app's router entry files — countable app behavior.";

function handlerSymbolCandidates(contract: BehaviorContract): string[] {
  if (!contract.handler) return [];
  if (contract.controller) {
    return [`${contract.controller}.${contract.handler}`];
  }
  return [contract.handler];
}

function behaviorSurfaceExclusionReason(relPath: string, name: string, memberOf?: string): string | null {
  const path = `/${relPath.replace(/\\/g, "/")}`;
  const owner = memberOf || (name.includes(".") ? name.slice(0, name.indexOf(".")) : "");
  const methodName = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
  if (UTILITY_DIRECTORY_EXCLUDE_RE.test(path)) {
    return "Utility/model/tooling path — infrastructure plumbing, excluded from the behavior denominator.";
  }
  if (PRESENTATION_ASSET_PATH_RE.test(path)) {
    return "Presentation asset/icon path — excluded from the behavior denominator.";
  }
  if (FRAMEWORK_HOOK_METHOD_RE.test(methodName)) {
    return "Framework lifecycle hook — excluded from the behavior denominator.";
  }
  if (owner && INFRA_SERVICE_NAME_RE.test(owner)) {
    return `Method of infrastructure service ${owner} — excluded from the behavior denominator.`;
  }
  if (INFRA_METHOD_SUFFIX_RE.test(methodName)) {
    return "Infrastructure accessor/registry method — excluded from the behavior denominator.";
  }
  if (BUILD_BOOTSTRAP_PREFIX_RE.test(methodName)) {
    return "Framework/build bootstrap method — excluded from the behavior denominator.";
  }
  return null;
}

function behaviorSurfaceReason(relPath: string, name: string, memberOf?: string): string | null {
  const exclusionReason = behaviorSurfaceExclusionReason(relPath, name, memberOf);
  if (exclusionReason) return null;
  const owner = memberOf || (name.includes(".") ? name.slice(0, name.indexOf(".")) : "");
  const servicePath = BEHAVIOR_SERVICE_PATH_RE.test(relPath);
  if (BEHAVIOR_SURFACE_PATH_RE.test(relPath) || (BEHAVIOR_SURFACE_FILE_RE.test(relPath) && !servicePath)) {
    return "API/service/route/job-adjacent source path — countable behavior surface.";
  }
  if (owner && BEHAVIOR_OWNER_RE.test(owner)) {
    return `Method of ${owner} — service/API/job-adjacent behavior surface.`;
  }
  if (CLIENT_FACTORY_NAME_RE.test(name)) return null;
  if (servicePath && BEHAVIOR_SURFACE_NAME_RE.test(name)) {
    return "Service-adjacent behavior-like function — countable behavior surface.";
  }
  if (BEHAVIOR_SURFACE_NAME_RE.test(name)) {
    return "Handler/service/job-like symbol name — countable behavior surface.";
  }
  return null;
}

const RUNTIME_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;

type CliFramework = "oclif" | "salesforce-cli" | "commander";

/**
 * Return qualified `Class.run` symbols whose class extends a CLI command base
 * imported from a known runtime package. This is deliberately import-scoped:
 * a local class merely named Command/SfCommand never becomes an entry point.
 */
function cliEntrySymbols(content: string): Map<string, CliFramework> {
  const out = new Map<string, CliFramework>();
  const sourceFile = ts.createSourceFile("cli-entry.tsx", content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const importedBases = new Map<string, CliFramework>();

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause || stmt.importClause.isTypeOnly) continue;
    const source = stmt.moduleSpecifier.text;
    const framework: CliFramework | undefined =
      source === "@oclif/core" ? "oclif" :
      source === "@salesforce/sf-plugins-core" ? "salesforce-cli" :
      source === "commander" ? "commander" :
      undefined;
    if (!framework) continue;
    const bindings = stmt.importClause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = element.propertyName?.text ?? element.name.text;
      if (imported === "Command" || imported === "SfCommand") importedBases.set(element.name.text, framework);
    }
  }

  for (const stmt of sourceFile.statements) {
    if (!ts.isClassDeclaration(stmt) || !stmt.name) continue;
    let framework: CliFramework | undefined;
    for (const clause of stmt.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const type of clause.types) {
        if (ts.isIdentifier(type.expression)) framework = importedBases.get(type.expression.text) ?? framework;
      }
    }
    if (!framework) continue;
    const hasRun = stmt.members.some(
      (member) =>
        ts.isMethodDeclaration(member) &&
        !!member.body &&
        ts.isIdentifier(member.name) &&
        member.name.text === "run"
    );
    if (hasRun) out.set(`${stmt.name.text}.run`, framework);
  }

  return out;
}

/**
 * Resolve package-level public entry modules from package metadata and the two
 * conventional source entry paths. This gives libraries a semantic behavior
 * surface without treating every exported helper in the repository as product
 * behavior.
 */
interface PublicEntryPaths {
  /**
   * Files a library package's public entry reaches through relative imports (`import`, `export … from`,
   * `require`, `import()`), within that package. Only packages not marked `"private": true` are
   * libraries; an app's entry widens nothing.
   */
  reached: Set<string>;
  /**
   * Files a private package's router entry files reach through run-time imports, within that package.
   * The entry files are recognised by folder layout and export shape (see `routerEntryFiles`).
   */
  appReached: Set<string>;
  /** Those router entry files. */
  appEntries: Set<string>;
  /** Public entry modules, including files handed out as `exports.name = require("./x")`. */
  entries: Set<string>;
  /** The same set without that CommonJS property rule — what 0.2.58 treats as public. */
  baseline: Set<string>;
  /** Per public entry file: relative re-exports made in a spelling that is not followed. */
  notFollowed: Map<string, Array<{ path: string; line: number }>>;
}

function packagePublicEntryPaths(root: string, relPaths: string[]): PublicEntryPaths {
  const normalizedPaths = new Set(relPaths.map((relPath) => relPath.replace(/\\/g, "/")));
  const entries = new Set<string>();
  const extensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];

  const addCandidate = (packageDir: string, rawTarget: string): void => {
    if (!rawTarget || rawTarget.includes("*") || rawTarget.startsWith("#")) return;
    const cleanTarget = rawTarget.replace(/^\.\//, "").split(/[?#]/, 1)[0];
    if (!cleanTarget || cleanTarget.startsWith("../") || path.isAbsolute(cleanTarget)) return;
    const relativeTarget = packageDir ? `${packageDir}/${cleanTarget}` : cleanTarget;
    const candidates = new Set<string>([relativeTarget]);
    const withoutExt = relativeTarget.replace(RUNTIME_SOURCE_EXT_RE, "");
    for (const extension of extensions) candidates.add(`${withoutExt}${extension}`);

    // Published packages often expose dist/index.js while analyzing src/index.ts.
    const sourceBase = cleanTarget.replace(/^(?:dist|lib|build)\//, "src/").replace(RUNTIME_SOURCE_EXT_RE, "");
    const sourceTarget = packageDir ? `${packageDir}/${sourceBase}` : sourceBase;
    for (const extension of extensions) candidates.add(`${sourceTarget}${extension}`);

    for (const candidate of candidates) {
      if (normalizedPaths.has(candidate)) entries.add(candidate);
    }
  };

  const collectTargets = (value: unknown, targets: string[]): void => {
    if (typeof value === "string") {
      targets.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) collectTargets(item, targets);
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) collectTargets(item, targets);
    }
  };

  const librarySeeds: Array<{ file: string; packageDir: string }> = [];
  const appSeeds: Array<{ file: string; packageDir: string }> = [];
  for (const manifestPath of [...normalizedPaths].sort()) {
    if (path.posix.basename(manifestPath) !== "package.json") continue;
    const packageDir = path.posix.dirname(manifestPath) === "." ? "" : path.posix.dirname(manifestPath);
    const before = new Set(entries);
    let library = false;
    try {
      const manifest = JSON.parse(readFileSync(path.join(root, manifestPath), "utf8")) as Record<string, unknown>;
      library = manifest.private !== true;
      if (!library) for (const file of routerEntryFiles(root, normalizedPaths, packageDir)) appSeeds.push({ file, packageDir });
      const targets: string[] = [];
      for (const field of ["exports", "main", "module", "browser"]) collectTargets(manifest[field], targets);
      for (const target of targets) addCandidate(packageDir, target);
    } catch {
      // Malformed package metadata is reported elsewhere; it must not stop analysis.
    }

    for (const conventional of ["index", "src/index"]) {
      for (const extension of extensions) addCandidate(packageDir, `${conventional}${extension}`);
    }
    if (library) for (const file of entries) if (!before.has(file)) librarySeeds.push({ file, packageDir });
  }

  // Public package entries are often zero-logic barrels. Follow only explicit,
  // relative AST re-exports so the callable implementation remains public
  // without widening every internal helper into the denominator. Handles both
  // ESM barrels and the conventional CommonJS `module.exports = require(...)`.
  // `followPropertyRequires` adds the CommonJS property form
  // (`exports.name = require("./x")`), applied again in each file it reaches.
  const seeds = [...entries];
  const notFollowed = new Map<string, Array<{ path: string; line: number }>>();
  const follow = (followPropertyRequires: boolean): Set<string> => {
    const entries = new Set<string>(seeds);
    const queued = [...entries];
    const visited = new Set<string>();
    const addRelativeTarget = (fromFile: string, rawTarget: string): void => {
      if (!rawTarget.startsWith(".")) return;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), rawTarget));
      if (base === ".." || base.startsWith("../")) return;
      const candidates = new Set<string>([base]);
      const withoutExt = base.replace(RUNTIME_SOURCE_EXT_RE, "");
      for (const extension of extensions) {
        candidates.add(`${withoutExt}${extension}`);
        candidates.add(`${withoutExt}/index${extension}`);
      }
      for (const candidate of candidates) {
        if (normalizedPaths.has(candidate) && !entries.has(candidate)) {
          entries.add(candidate);
          queued.push(candidate);
        }
      }
    };
    while (queued.length) {
      const entry = queued.shift();
      if (!entry || visited.has(entry)) continue;
      visited.add(entry);
      try {
        const source = ts.createSourceFile(entry, readFileSync(path.join(root, entry), "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
        if (followPropertyRequires) {
          const reexports = entryFileReexports(source);
          for (const target of reexports.followed) addRelativeTarget(entry, target);
          if (reexports.notFollowed.length > 0) notFollowed.set(entry, reexports.notFollowed);
        }
        for (const statement of source.statements) {
          if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
            addRelativeTarget(entry, statement.moduleSpecifier.text);
            continue;
          }
          if (!ts.isExpressionStatement(statement)) continue;
          let assignment = ts.isBinaryExpression(statement.expression) && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
            ? statement.expression
            : undefined;
          while (assignment) {
            const left = assignment.left;
            const isModuleExports = ts.isPropertyAccessExpression(left)
              && ts.isIdentifier(left.expression)
              && left.expression.text === "module"
              && left.name.text === "exports";
            if (isModuleExports && ts.isCallExpression(assignment.right) && ts.isIdentifier(assignment.right.expression) && assignment.right.expression.text === "require") {
              const [arg] = assignment.right.arguments;
              if (arg && ts.isStringLiteral(arg)) addRelativeTarget(entry, arg.text);
            }
            assignment = ts.isBinaryExpression(assignment.right) && assignment.right.operatorToken.kind === ts.SyntaxKind.EqualsToken
              ? assignment.right
              : undefined;
          }
        }
      } catch {
        // An unreadable barrel cannot widen the public surface; keep the manifest entry only.
      }
    }
    return entries;
  };
  const baseline = follow(false);
  return {
    entries: follow(true),
    baseline,
    notFollowed,
    reached: libraryReach(root, normalizedPaths, librarySeeds, extensions),
    appReached: libraryReach(root, normalizedPaths, appSeeds, extensions),
    appEntries: new Set(appSeeds.map((seed) => seed.file))
  };
}

const ROUTER_ENTRY_PATH_RE = /^(?:src\/)?(?:app|pages|routes)\/.+\.[cm]?[jt]sx?$/;
const ROUTER_MIDDLEWARE_PATH_RE = /^(?:src\/)?middleware\.[cm]?[jt]s$/;
const ROUTER_NON_ENTRY_RE = /\.d\.[cm]?ts$|\.(?:test|spec|stories)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\//;
const HTTP_METHOD_EXPORT_RE = /^(?:GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD|ALL)$/;

/**
 * The files a file-based router starts from, in one private package: under a folder named `app`,
 * `pages` or `routes` (at the package root or under `src/`), a file that default-exports a function
 * or class (a page, a layout) or exports an HTTP method handler; and a root `middleware` file that
 * exports a function. Decided by where the file is and what it exports: no framework is named.
 */
function routerEntryFiles(root: string, paths: ReadonlySet<string>, packageDir: string): string[] {
  const out: string[] = [];
  const prefix = packageDir ? `${packageDir}/` : "";
  for (const file of [...paths].sort()) {
    if (!file.startsWith(prefix)) continue;
    const local = file.slice(prefix.length);
    const middleware = ROUTER_MIDDLEWARE_PATH_RE.test(local);
    if ((!middleware && !ROUTER_ENTRY_PATH_RE.test(local)) || ROUTER_NON_ENTRY_RE.test(local)) continue;
    let source: ts.SourceFile;
    try {
      source = ts.createSourceFile(file, readFileSync(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
    } catch {
      continue;
    }
    if (exportsRouterEntry(source, middleware)) out.push(file);
  }
  return out;
}

function exportsRouterEntry(source: ts.SourceFile, anyExportedFunction: boolean): boolean {
  const exported = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
    (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined)?.some((m) => m.kind === kind) ?? false;
  for (const stmt of source.statements) {
    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      if (!exported(stmt, ts.SyntaxKind.ExportKeyword)) continue;
      if (exported(stmt, ts.SyntaxKind.DefaultKeyword)) return true;
      if (ts.isFunctionDeclaration(stmt) && stmt.name && (anyExportedFunction || HTTP_METHOD_EXPORT_RE.test(stmt.name.text))) return true;
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      // `export default Page`, `export default wrap(Page)`, `export default () => …`
      const e = stmt.expression;
      if (ts.isIdentifier(e) || ts.isCallExpression(e) || ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isClassExpression(e)) return true;
    } else if (ts.isVariableStatement(stmt) && exported(stmt, ts.SyntaxKind.ExportKeyword)) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const fn = ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer);
        if (HTTP_METHOD_EXPORT_RE.test(d.name.text) || (anyExportedFunction && fn)) return true;
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      // `export { handler as GET }`, `export { Page as default }`
      for (const el of stmt.exportClause.elements) if (!el.isTypeOnly && (el.name.text === "default" || HTTP_METHOD_EXPORT_RE.test(el.name.text))) return true;
    }
  }
  return false;
}

/** Module specifiers a file loads at run time: imports, re-exports, `require`, `import()`. Type-only ones are skipped. */
function runtimeSpecifiers(source: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) out.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) out.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (!node.isTypeOnly && ts.isExternalModuleReference(ref) && ts.isStringLiteral(ref.expression)) out.push(ref.expression.text);
      return;
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression;
      if ((ts.isIdentifier(callee) && callee.text === "require") || callee.kind === ts.SyntaxKind.ImportKeyword) out.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * Every file a package's entry files reach through run-time imports, kept inside that package. A relative
 * specifier is joined to the importing file; any other is asked of the import resolver, so an alias
 * declared in the package's `tsconfig` (`paths`, `baseUrl`) is followed and an installed package is not.
 */
function libraryReach(
  root: string,
  paths: ReadonlySet<string>,
  seeds: ReadonlyArray<{ file: string; packageDir: string }>,
  extensions: readonly string[]
): Set<string> {
  const reached = new Set<string>();
  const visited = new Set<string>();
  const queue = seeds.map((seed) => ({ ...seed }));
  const inside = (file: string, packageDir: string): boolean => packageDir === "" || file.startsWith(`${packageDir}/`);
  while (queue.length) {
    const item = queue.shift()!;
    const key = `${item.packageDir}\u0000${item.file}`;
    if (visited.has(key)) continue;
    visited.add(key);
    reached.add(item.file);
    let source: ts.SourceFile;
    try {
      source = ts.createSourceFile(item.file, readFileSync(path.join(root, item.file), "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
    } catch {
      continue;
    }
    for (const spec of runtimeSpecifiers(source)) {
      let hit: string | undefined;
      if (spec.startsWith(".")) {
        const base = path.posix.normalize(path.posix.join(path.posix.dirname(item.file), spec.split(/[?#]/, 1)[0]));
        if (base === ".." || base.startsWith("../")) continue;
        const withoutExt = base.replace(RUNTIME_SOURCE_EXT_RE, "");
        const candidates = [base, ...extensions.map((e) => `${withoutExt}${e}`), ...extensions.map((e) => `${base}/index${e}`)];
        hit = candidates.find((candidate) => paths.has(candidate) && RUNTIME_SOURCE_EXT_RE.test(candidate));
      } else {
        hit = resolveAliasedSpecifier(root, paths, spec, item.file);
      }
      if (hit && inside(hit, item.packageDir)) queue.push({ file: hit, packageDir: item.packageDir });
    }
  }
  return reached;
}

/** A non-relative specifier that the import resolver places in a scanned source file of this checkout, or undefined. */
function resolveAliasedSpecifier(root: string, paths: ReadonlySet<string>, spec: string, fromFile: string): string | undefined {
  if (spec.startsWith("node:")) return undefined;
  let resolved: ReturnType<typeof resolveImport>;
  try {
    resolved = resolveImport(spec, path.join(root, fromFile));
  } catch {
    return undefined;
  }
  if (!resolved.resolvedFileName || resolved.isExternal) return undefined;
  for (const base of new Set([root, realRootOf(root)])) {
    const rel = path.relative(base, resolved.resolvedFileName).split(path.sep).join("/");
    if (!rel.startsWith("../") && paths.has(rel) && RUNTIME_SOURCE_EXT_RE.test(rel) && !/\.d\.[cm]?ts$/.test(rel)) return rel;
  }
  return undefined;
}

function realRootOf(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

const FLOW_LINK_STOPWORDS = new Set([
  "test",
  "tests",
  "spec",
  "should",
  "works",
  "found",
  "from",
  "names",
  "behavior",
  "behaviors",
  "service",
  "controller",
  "handler",
  "route",
  "api",
  "src",
  "app"
]);

function textTokens(text: string): Set<string> {
  const spaced = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .filter((t) => t.length >= 3 && !FLOW_LINK_STOPWORDS.has(t));
  return new Set(spaced);
}

// Folders that only say where tests live (`tests/unit/`, `tests/test_pkg/`) carry
// no behavior words, so moving tests between them must not change name matches.
// A container-named folder that also names a code folder (`integrations/`) mirrors
// the code and keeps its words.
const TEST_CONTAINER_FOLDER_RE = /^(?:tests?|__tests__|spec|unit|integration|functional|e2e|acceptance)$/i;
const TEST_NAMED_FOLDER_RE = /^(?:tests?_.+|.+_tests?)$/i;
export function testPathForNameMatch(file: string, codeFolders: ReadonlySet<string>): string {
  const parts = file.split("/");
  const name = parts.pop() ?? "";
  const kept = parts.filter(
    (folder) => !((TEST_CONTAINER_FOLDER_RE.test(folder) && !codeFolders.has(folder.toLowerCase())) || TEST_NAMED_FOLDER_RE.test(folder))
  );
  return [...kept, name].join("/");
}

function tokenJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) if (b.has(t)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

interface RiskScopedConfirmInput {
  candidates: ConfirmCandidate[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  candidate_edges: CandidateEdge[];
  root: string;
  confirmFileLimit: number;
  riskSymbolLimit: number;
  eligibleSymbolsByFile: Map<string, string[]>;
}

function selectRiskScopedConfirmCandidates(input: RiskScopedConfirmInput): { candidates: ConfirmCandidate[]; riskSymbols: number; involvedFiles: number } {
  const graph: LocalGraph = {
    schema_version: LOCAL_GRAPH_SCHEMA_VERSION,
    workspace: { name: path.basename(input.root), root: input.root, root_hash: hashString(input.root), source_upload_policy: "metadata_only" },
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
    sources: [],
    nodes: input.nodes,
    edges: input.edges,
    candidate_edges: input.candidate_edges,
    generation_runs: [],
    generated_tests: [],
    manifest: { generated_at: new Date(0).toISOString(), git: null, files: {} }
  };
  const ranked = rankRiskGaps(graph, { limit: input.riskSymbolLimit, repoRoot: input.root });
  const scoreBySymbol = new Map(ranked.map((gap, index) => [gap.id, { score: gap.risk_score, rank: index }]));
  const fileScore = new Map<string, { score: number; rank: number; symbols: number }>();
  for (const [file, names] of input.eligibleSymbolsByFile) {
    for (const name of names) {
      const risk = scoreBySymbol.get(`sym:${file}#${name}`);
      if (!risk) continue;
      const existing = fileScore.get(file);
      if (!existing || risk.score > existing.score || (risk.score === existing.score && risk.rank < existing.rank)) {
        fileScore.set(file, { ...risk, symbols: 1 });
      } else if (existing) {
        existing.symbols++;
      }
    }
  }
  const rankedCandidates = input.candidates
    .filter((candidate) => fileScore.has(candidate.implRel))
    .sort((a, b) => {
      const ar = fileScore.get(a.implRel);
      const br = fileScore.get(b.implRel);
      return (
        (br?.score ?? 0) - (ar?.score ?? 0) ||
        (ar?.rank ?? Number.MAX_SAFE_INTEGER) - (br?.rank ?? Number.MAX_SAFE_INTEGER) ||
        a.implRel.localeCompare(b.implRel) ||
        a.testRel.localeCompare(b.testRel)
      );
    });
  const selected: ConfirmCandidate[] = [];
  const involved = new Set<string>();
  for (const candidate of rankedCandidates) {
    const next = new Set(involved);
    next.add(candidate.testAbs);
    next.add(candidate.implAbs);
    if (next.size > input.confirmFileLimit) continue;
    selected.push(candidate);
    involved.clear();
    for (const file of next) involved.add(file);
  }
  const selectedFiles = new Set(selected.map((candidate) => candidate.implRel));
  let riskSymbols = 0;
  for (const file of selectedFiles) riskSymbols += fileScore.get(file)?.symbols ?? 0;
  return { candidates: selected, riskSymbols, involvedFiles: involved.size };
}

export interface AnalyzeOptions {
  /** Further `.orangeproignore`-format files (absolute paths) whose rules apply to this scan: the workspace's own, when it is not the scanned folder. */
  extraIgnoreFiles?: string[];
  /** Files whose content the analyzer may read for cheap symbol/framework metadata. */
  readContent?: boolean;
  /** Cap on inferred behavior anchors. Defaults to DEFAULT_MAX_INFERRED_FLOWS; lower to bound a run. */
  maxInferredFlows?: number;
  /** Cap on files scanned. Defaults to walk.ts DEFAULT_MAX_FILES; lower to bound a run. */
  maxFiles?: number;
  /** Cap on total extracted code symbols (the denominator's code surface). Defaults to MAX_TOTAL_SYMBOLS; raise on big monorepos. */
  maxSymbols?: number;
  /** Wall-clock budget (ms) for the per-file scan. When exceeded the scan stops and records
   *  not_analyzed_due_to_budget (a DISCLOSED partial — never silent). undefined = no budget. */
  maxAnalyzeMs?: number;
  /** Injectable monotonic clock (ms) for deterministic budget tests. Defaults to Date.now. */
  now?: () => number;
  /** Persistent parse cache (content-hash keyed). When provided, unchanged files reuse their
   *  parse outputs instead of re-running extraction. Hit-rate is recorded in analysis.parse_cache. */
  parseCache?: ParseCache;
  /** Persistent module-resolution cache (Phase 5.4.3). Reuses resolveModuleName results when
   *  the filesystem shape + config are unchanged. Hit-rate recorded in analysis.resolver_cache. */
  resolverCache?: ResolverCache;
}

/**
 * Build an OrangePro-shaped graph fragment from a local checkout/path.
 *
 * Fully deterministic and static — no LLM. Stores metadata only (paths, names,
 * hashes): file content is read in-process but never persisted.
 *
 * Node/property conventions (consumed by score, gaps, generation, pack):
 *  - File        properties: { language, role, test_layer? }
 *  - ConfigFile  properties: { role }
 *  - TestCase    external_id `test:<relPath>`; properties: { framework?, test_layer, file, test_names[] }
 *  - CodeSymbol  external_id `sym:<relPath>#<name>`; properties: { symbol_kind, file, start_line?, end_line? }
 *  - Framework   external_id `framework:<name>`; properties: { category, test_layer? }
 *  - Package     external_id `package:<name>`; properties: { ecosystem, dependencies[] }
 *  - Service     external_id `service:<area>` (inferred, weak); properties: { area, inferred_from }
 *  - UserFlow    external_id `flow:<slug>`  (inferred, weak); properties: { area, inferred_from, example_behaviors[] }
 */
export function analyzeRepo(root: string, opts: AnalyzeOptions = {}): AnalyzeFragment {
  // A long-lived process (MCP server) must never resolve with a stale tsconfig
  // or export surface: reset both resolve-layer caches at the start of every run.
  resetResolverCaches();
  resetExportIndexCache();
  const readContent = opts.readContent !== false;
  const maxFlows = Math.max(1, opts.maxInferredFlows ?? DEFAULT_MAX_INFERRED_FLOWS);
  const maxSymbols = Math.max(1, opts.maxSymbols ?? MAX_TOTAL_SYMBOLS);
  const ignore = loadIgnore(root, opts.extraIgnoreFiles);
  const { files, truncated: filesCapHit, max_files: maxFiles } = walkFilesWithMeta(root, ignore, { maxFiles: opts.maxFiles });
  const publicEntries = packagePublicEntryPaths(
    root,
    files.map((file) => file.relPath)
  );
  const publicEntryFiles = publicEntries.entries;
  const warnings: string[] = [];
  // Wall-clock budget for the per-file scan (DISCLOSED partial when hit; never silent).
  const now = opts.now ?? (() => Date.now());
  const scanStartMs = now();
  const budgetMs = opts.maxAnalyzeMs != null && opts.maxAnalyzeMs > 0 ? opts.maxAnalyzeMs : null;
  let filesProcessed = 0;
  let budgetStopped = false;

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const candidate_edges: CandidateEdge[] = [];
  const file_entries: Record<string, ManifestFileEntry> = {};

  const repoName = baseName(root) || "workspace";
  const repoScopeId = `repo:${slugify(repoName)}`;
  const combinedHash = hashString(files.map((f) => f.hash).sort().join("|"));
  const source: SourceScope = {
    source_scope_id: repoScopeId,
    source_system: "repo",
    source_type: "local_checkout",
    display_name: repoName,
    content_hash: combinedHash,
    metadata: { file_count: files.length, root_name: repoName }
  };

  const prov = (ref: string, quote_hash?: string): Provenance => ({
    source_scope_id: repoScopeId,
    source_ref: ref,
    quote_hash,
    detector: DETECTOR
  });

  // Root anchor.
  nodes.push(
    makeNode({
      kind: "TenantStub",
      external_id: "tenant:local",
      title: repoName,
      properties: { local_only: true },
      evidence_strength: "hard",
      review_status: "auto_detected",
      confidence: 1,
      provenance: prov(repoScopeId)
    })
  );

  const frameworkIds = new Set<string>();
  const packageIds = new Set<string>();
  const serviceIds = new Set<string>();
  const flowIds = new Set<string>();
  let symbolCount = 0;
  let symbolCapHit = false;
  let symbolFilesTruncated = 0;
  let excludedBoilerplate = 0;
  // Phase 4 confirmer inputs: denominator-eligible exported symbol names per code
  // file, and every CodeSymbol external_id that made it into the graph (so a
  // confirmed-but-capped symbol downgrades instead of COVERS-ing the file).
  const eligibleSymbolsByFile = new Map<string, string[]>();
  // Proof-edge eligibility for non-TS languages. A hard TESTED_BY/COVERS proof edge is REAL
  // derivable evidence (a test the repo already runs), independent of the entry-point-adjacent
  // DENOMINATOR bar. It admits behavior-callable symbols that are `eligible` OR merely
  // `not_entry_point_adjacent` (e.g. a Formatter/Converter SPI method like PetTypeFormatter#print)
  // but still EXCLUDES infra plumbing (behaviorSurfaceExcluded) and boilerplate/generated. Used
  // only by the Go/Java/Python proof-target resolvers; `eligibleSymbolsByFile` (the denominator)
  // is unchanged, so this never widens the denominator.
  const proofEligibleSymbolsByFile = new Map<string, string[]>();
  const codeSymbolIds = new Set<string>();
  let testFiles = 0;
  let flowsTruncated = 0;
  let sawPythonTest = false;
  let pytestRef = "";
  // For linking each test file to its likely source sibling by basename stem.
  const codeFilesByStem = new Map<string, Array<{ relPath: string; dir: string }>>();
  // All scanned source-file relPaths — drives precise per-language convention
  // linkage (predict-and-verify a sibling path actually exists in scope).
  const codeFileSet = new Set<string>();
  const generatedCodeFiles = new Set<string>();
  const behaviorContractsByFramework = new Map<string, number>();
  const behaviorContractsByKind = new Map<string, number>();
  const behaviorContractsByFile = new Map<string, BehaviorContract[]>();
  let behaviorContractsTotal = 0;
  let behaviorContractsHandlerEdges = 0;
  const testFileStems: Array<{ relPath: string; stem: string; dir: string }> = [];
  // TS/JS test+code files fed to the import-graph resolver (Gate 1).
  const resolveFiles: Array<{ abs: string; rel: string; role: "test" | "source" }> = [];
  const pyRouteFiles: Array<{ abs: string; rel: string; role: "test" | "source" }> = [];
  // Emitted CodeSymbol names per file — the call graph resolves callers/callees
  // ONLY to symbols that actually became nodes (the "known symbol" invariant).
  const symbolsByFile = new Map<string, Set<string>>();
  // TS/JS export shapes (exportShapes.ts). Position-bound names are inline
  // functions of an exported object literal and unnamed defaults: not module
  // bindings, so a same-file free call `name()` never targets them. Member
  // aliases answer `this.<alias>()`; export aliases answer a lookup from another
  // file by imported name.
  const positionBoundByFile = new Map<string, Set<string>>();
  // Prototype methods are instance members: a static call `F.name()` never reaches them.
  const prototypeMembersByFile = new Map<string, Set<string>>();
  const newlyVisibleByFile = new Map<string, Set<string>>();
  // Symbols named by an export key (`exports.send = function`), not by a module binding.
  const unboundNamesByFile = new Map<string, Set<string>>();
  // Functions made visible by reference whose own name is not an exported name.
  const ownNameNotExportedByFile = new Map<string, Set<string>>();
  const literalKeysByFile = new Map<string, Map<string, string>>();
  const memberAliasesByFile = new Map<string, Map<string, string>>();
  const exportAliasesByFile = new Map<string, Map<string, string>>();
  /** Per file: the name a wrapper call exports under -> the module-level function it was handed. */
  const wrappedExportsByFile = new Map<string, Map<string, string>>();
  /** The symbol a file hands out as its whole module (`module.exports = name`), for `var x = require("./file")` calls. */
  const wholeModuleExportByFile = new Map<string, string>();
  const notSupportedByFile = new Map<string, NotSupportedEntry[]>();
  const addToSetMap = (map: Map<string, Set<string>>, key: string, value: string): void => {
    const existing = map.get(key);
    if (existing) existing.add(value);
    else map.set(key, new Set([value]));
  };
  // Retained callee NAMES (no node, no edge) for calls the resolver cannot anchor —
  // shared by the TS/JS loop and the tree-sitter loop; persisted as external_callees.
  const externalCalleesByCaller = new Map<string, Set<string>>();
  const recordExternalCallee = (callerId: string, name: string): void => {
    let set = externalCalleesByCaller.get(callerId);
    if (!set) { set = new Set(); externalCalleesByCaller.set(callerId, set); }
    if (set.size < 32) set.add(name);
  };
  // Stronger than an unanchored receiver name: the qualifier is a runtime
  // binding imported from a bare external module. Preserve that provenance so
  // risk scoring can recognize replacement operations without treating every
  // local `replace*` method as destructive.
  const importedStaticCalleesByCaller = new Map<string, Set<string>>();
  const recordImportedStaticCallee = (callerId: string, name: string): void => {
    let set = importedStaticCalleesByCaller.get(callerId);
    if (!set) { set = new Set(); importedStaticCalleesByCaller.set(callerId, set); }
    if (set.size < 32) set.add(name);
  };
  // Raw (caller, callee) call pairs per TS/JS code file, resolved after the
  // import graph is built (cross-file calls need its bindings + targets).
  const rawCallsByFile = new Map<string, RawCall[]>();
  // Raw imports/calls for tree-sitter languages. Edges are emitted only after
  // every CodeSymbol exists, so endpoints are known and ambiguity can underlink.
  const nonTsStructureByFile = new Map<string, { language: string; structure: TreeSitterStructure }>();
  const goTestStructureByFile = new Map<string, TreeSitterStructure>();
  const javaTestStructureByFile = new Map<string, TreeSitterStructure>();
  const pythonTestStructureByFile = new Map<string, TreeSitterStructure>();
  const goModulesByDir = new Map<string, string>();

  /** Human-readable feature name from a test/module file (drops test suffixes). */
  const featureName = (relPath: string): string => {
    const cleaned = baseName(relPath)
      .replace(/\.(test|spec)\.[a-z0-9]+$/i, "")
      .replace(/^test_/, "")
      .replace(/_test$/, "")
      .replace(/\.[a-z0-9]+$/i, "");
    const human = cleaned.replace(/[-_.]+/g, " ").trim();
    return human || "behaviors";
  };

  /** Bare module name (lowercased) used to match a test file to its source sibling. */
  const moduleStem = (relPath: string): string => {
    let s = baseName(relPath).replace(/\.[a-z0-9]+$/i, ""); // drop extension
    s = s.replace(/\.(test|spec)$/i, ""); // card.test -> card
    s = s.replace(/^test[_.]/i, ""); // test_card -> card
    s = s.replace(/[_.](test|spec)$/i, ""); // card_test -> card
    return s.toLowerCase();
  };
  const dirOf = (relPath: string): string => {
    const i = relPath.lastIndexOf("/");
    return i >= 0 ? relPath.slice(0, i) : "";
  };

  const readSafe = (absPath: string): string | null => {
    if (!readContent) return null;
    try {
      return readFileSync(absPath, "utf8");
    } catch {
      return null;
    }
  };
  const isNonProductFile = (relPath: string): boolean => isNonProductPath(relPath) || generatedCodeFiles.has(relPath);

  const addFramework = (name: string, category: "test" | "build" | "runtime", test_layer: string | undefined, ref: string): void => {
    const external_id = `framework:${name}`;
    if (!frameworkIds.has(external_id)) {
      frameworkIds.add(external_id);
      nodes.push(
        makeNode({
          kind: "Framework",
          external_id,
          title: name,
          properties: { category, ...(test_layer ? { test_layer } : {}) },
          evidence_strength: "hard",
          review_status: "auto_detected",
          confidence: 1,
          provenance: prov(ref)
        })
      );
    }
  };

  const topArea = (relPath: string): string => {
    const parts = relPath.split("/").filter(Boolean);
    const skip = new Set(["src", "app", "lib", "packages", "tests", "test", "e2e", "__tests__", "spec"]);
    for (const part of parts.slice(0, parts.length - 1)) {
      if (!skip.has(part.toLowerCase())) return part;
    }
    return parts.length > 1 ? parts[0] : "core";
  };

  // Per-directory evidence tally, to suggest non-evidence dirs for .orangeproignore.
  const dirTally = new Map<string, { other: number; useful: number }>();

  for (const file of files) {
    // Budget gate: stop the per-file scan once the wall-clock budget is exhausted. The
    // remaining files are recorded as not_analyzed_due_to_budget (disclosed partial).
    if (budgetMs != null && now() - scanStartMs >= budgetMs) {
      budgetStopped = true;
      break;
    }
    filesProcessed++;
    const role = roleOf(file.relPath);
    const dirKey = dirOf(file.relPath) || "(root)";
    const dt = dirTally.get(dirKey) ?? { other: 0, useful: 0 };
    if (role === "other") dt.other++;
    else dt.useful++;
    dirTally.set(dirKey, dt);
    file_entries[file.relPath] = { hash: file.hash, size: file.size, kind: manifestKindOf(file.relPath) };
    const base = baseName(file.relPath);

    // conftest.py is a strong pytest signal even though it is not a test file.
    if (base === "conftest.py") {
      sawPythonTest = true;
      pytestRef = pytestRef || file.relPath;
    }

    if (role === "config") {
      nodes.push(
        makeNode({
          kind: "ConfigFile",
          external_id: file.relPath,
          title: base,
          properties: { role: "config" },
          evidence_strength: "hard",
          review_status: "auto_detected",
          confidence: 1,
          provenance: prov(file.relPath),
          content_hash: file.hash
        })
      );

      const fwFromConfig = frameworkFromConfig(file.relPath);
      if (fwFromConfig) {
        addFramework(fwFromConfig.name, fwFromConfig.category, fwFromConfig.test_layer, file.relPath);
        edges.push(
          makeEdge({
            from_external_id: `framework:${fwFromConfig.name}`,
            to_external_id: file.relPath,
            relationship_type: "CONFIGURED_BY",
            evidence_strength: "hard",
            review_status: "auto_detected",
            provenance: prov(file.relPath)
          })
        );
      }

      const content = readSafe(file.absPath);
      if (content && base === "package.json") {
        const { pkg, frameworks } = detectFromPackageJson(file.relPath, content);
        if (pkg && !packageIds.has(`package:${pkg.name}`)) {
          packageIds.add(`package:${pkg.name}`);
          nodes.push(
            makeNode({
              kind: "Package",
              external_id: `package:${pkg.name}`,
              title: pkg.name,
              properties: { ecosystem: pkg.ecosystem, dependencies: pkg.dependencies },
              evidence_strength: "hard",
              review_status: "auto_detected",
              confidence: 1,
              provenance: prov(file.relPath)
            })
          );
        }
        for (const fw of frameworks) addFramework(fw.name, fw.category, fw.test_layer, file.relPath);
      } else if (content) {
        if (base === "go.mod") {
          const m = content.match(/^\s*module\s+(\S+)/m);
          if (m) goModulesByDir.set(dirOf(file.relPath), m[1]);
        }
        const pkg = detectManifestPackage(file.relPath, content);
        if (pkg && !packageIds.has(`package:${pkg.name}`)) {
          packageIds.add(`package:${pkg.name}`);
          nodes.push(
            makeNode({
              kind: "Package",
              external_id: `package:${pkg.name}`,
              title: pkg.name,
              properties: { ecosystem: pkg.ecosystem, dependencies: pkg.dependencies },
              evidence_strength: "hard",
              review_status: "auto_detected",
              confidence: 1,
              provenance: prov(file.relPath)
            })
          );
        }
        for (const fw of detectFrameworksFromManifest(file.relPath, content)) {
          addFramework(fw.name, fw.category, fw.test_layer, file.relPath);
          if (fw.name === "pytest") pytestRef = pytestRef || file.relPath;
        }
      }
      continue;
    }

    // Container File node for code/test/doc roles.
    const language = languageOf(file.relPath);
    nodes.push(
      makeNode({
        kind: "File",
        external_id: file.relPath,
        title: base,
        properties: { language, role },
        evidence_strength: "hard",
        review_status: "auto_detected",
        confidence: 1,
        provenance: prov(file.relPath),
        content_hash: file.hash
      })
    );

    if ((role === "test" || role === "code") && (language === "typescript" || language === "javascript")) {
      resolveFiles.push({ abs: file.absPath, rel: file.relPath, role: role === "test" ? "test" : "source" });
    }
    if ((role === "test" || role === "code") && language === "python") {
      pyRouteFiles.push({ abs: file.absPath, rel: file.relPath, role: role === "test" ? "test" : "source" });
    }
    if (role === "test") {
      testFiles++;
      testFileStems.push({ relPath: file.relPath, stem: moduleStem(file.relPath), dir: dirOf(file.relPath) });
      if (extOf(file.relPath) === "py") {
        sawPythonTest = true;
        pytestRef = pytestRef || file.relPath;
      }
      const content = readSafe(file.absPath);
      const { layer, confidence: layerConfidence, signals: layerSignals } = classifyTestLayer(file.relPath, content);
      const testNames = content
        ? opts.parseCache
          ? opts.parseCache.testNames(file.hash, () => extractTestNames(content))
          : extractTestNames(content)
        : [];
      const testExternalId = `test:${file.relPath}`;
      nodes.push(
        makeTestCaseNode({
          testRel: file.relPath,
          title: base,
          testLayer: layer,
          layerConfidence,
          layerSignals,
          testNames,
          sendsHttp: sendsHttpRequests(file.relPath, content),
          provenance: prov(file.relPath, content ? hashString(testNames.join("\n")) : undefined),
          contentHash: file.hash
        })
      );
      edges.push(
        makeEdge({
          from_external_id: testExternalId,
          to_external_id: file.relPath,
          relationship_type: "DEFINED_IN",
          evidence_strength: "hard",
          review_status: "auto_detected",
          provenance: prov(file.relPath)
        })
      );

      if (language === "go" && content && treeSitterReady("go")) {
        goTestStructureByFile.set(file.relPath, extractTreeSitterStructure(content, "go"));
      }
      if (language === "java" && content && treeSitterReady("java")) {
        javaTestStructureByFile.set(file.relPath, extractTreeSitterStructure(content, "java"));
      }
      if (language === "python" && content && treeSitterReady("python")) {
        pythonTestStructureByFile.set(file.relPath, extractTreeSitterStructure(content, "python"));
      }

      // Inferred behavior anchor (weak) grounded in real test names.
      if (testNames.length > 0) {
        const area = topArea(file.relPath);
        const flowId = `flow:${slugify(area + "-" + base)}`;
        if (!flowIds.has(flowId)) {
          if (flowIds.size >= maxFlows) {
            flowsTruncated++;
          } else {
            flowIds.add(flowId);
            const feature = featureName(file.relPath);
            const title = `${feature.charAt(0).toUpperCase()}${feature.slice(1)} (found from test names)`;
            nodes.push(
              makeNode({
                kind: "UserFlow",
                external_id: flowId,
                title,
                properties: { area, feature, inferred_from: "test_describe", example_behaviors: testNames.slice(0, 6), priority: "unknown" },
                evidence_strength: "weak",
                review_status: "inferred",
                confidence: 0.35,
                provenance: prov(file.relPath, hashString(testNames.join("\n"))),
                behavior_source: "test_inferred",
                denominator_eligible: false,
                denominator_reason: "Inferred from test names — a test cannot witness its own requirement."
              })
            );
            candidate_edges.push(
              makeCandidateEdge({
                from_external_id: flowId,
                to_external_id: testExternalId,
                relationship_type: "MAY_BE_TESTED_BY",
                evidence_strength: "weak",
                reason: "Behavior anchor inferred from test names in this file",
                confidence: 0.35,
                provenance: prov(file.relPath)
              })
            );
          }
        }
      }
    } else if (role === "code") {
      const stem = moduleStem(file.relPath);
      const entry = { relPath: file.relPath, dir: dirOf(file.relPath) };
      const list = codeFilesByStem.get(stem);
      if (list) list.push(entry);
      else codeFilesByStem.set(stem, [entry]);
      codeFileSet.add(file.relPath);

      const area = topArea(file.relPath);
      const serviceId = `service:${slugify(area)}`;
      if (!serviceIds.has(serviceId) && serviceIds.size < MAX_INFERRED_SERVICES && area !== "core") {
        serviceIds.add(serviceId);
        nodes.push(
          makeNode({
            kind: "Service",
            external_id: serviceId,
            title: area,
            properties: { area, inferred_from: "directory" },
            evidence_strength: "weak",
            review_status: "inferred",
            confidence: 0.3,
            provenance: prov(file.relPath)
          })
        );
      }

      const content = readSafe(file.absPath);
      const isGenerated = content ? isGeneratedCode(content) : false;
      const treeStructure =
        content && isTreeSitterLanguage(language) && treeSitterReady(language)
          ? extractTreeSitterStructure(content, language, file.relPath)
          : undefined;
      if (isGenerated) generatedCodeFiles.add(file.relPath);
      if (content && !isGenerated && !isNonProductPath(file.relPath)) {
        const behaviorContracts =
          language === "typescript" || language === "javascript"
            ? extractBehaviorContracts(content, file.relPath)
            : language === "python"
              ? (treeStructure?.pythonBehaviorContracts ?? [])
              : [];
        for (const contract of behaviorContracts) {
          if (behaviorSurfaceExclusionReason(file.relPath, contract.handler ?? contract.title)) continue;
          behaviorContractsTotal++;
          behaviorContractsByFramework.set(contract.framework, (behaviorContractsByFramework.get(contract.framework) ?? 0) + 1);
          behaviorContractsByKind.set(contract.kind, (behaviorContractsByKind.get(contract.kind) ?? 0) + 1);
          const contractsForFile = behaviorContractsByFile.get(file.relPath);
          if (contractsForFile) contractsForFile.push(contract);
          else behaviorContractsByFile.set(file.relPath, [contract]);
          nodes.push(
            makeNode({
              kind: "Endpoint",
              external_id: contract.id,
              title: contract.title,
              properties: {
                contract_kind: contract.kind,
                framework: contract.framework,
                method: contract.method,
                path: contract.path,
                file: contract.file,
                source: contract.source,
                ...(contract.handler ? { handler: contract.handler } : {}),
                ...(contract.controller ? { controller: contract.controller } : {}),
                ...(contract.route_prefix_status ? { route_prefix_status: contract.route_prefix_status } : {}),
                ...(contract.route_prefix ? { route_prefix: contract.route_prefix } : {})
              },
              evidence_strength: "hard",
              review_status: "auto_detected",
              confidence: 1,
              provenance: prov(file.relPath),
              behavior_source: "contract_entrypoint",
              denominator_eligible: false,
              denominator_reason: "Framework entrypoint contract discovered; tracked separately from the legacy CodeSymbol denominator in v1."
            })
          );
          edges.push(
            makeEdge({
              from_external_id: contract.id,
              to_external_id: file.relPath,
              relationship_type: "DEFINED_IN",
              evidence_strength: "hard",
              review_status: "auto_detected",
              provenance: prov(file.relPath)
            })
          );
        }
      }
      if (content && symbolCount >= maxSymbols && !symbolCapHit) {
        // The global cap can land exactly on a file boundary — the flag must
        // still flip, or every later file is skipped with zero disclosure.
        symbolCapHit = true;
        warnings.push(`Symbol extraction cap (${maxSymbols}) reached; some code symbols omitted. Raise ORANGEPRO_MAX_SYMBOLS to include them.`);
      }
      if (content && symbolCount < maxSymbols) {
        const extracted = opts.parseCache
          ? opts.parseCache.symbols(file.hash, `${language}#${extractionBackend(language)}`, () => extractFileSymbols(content, language))
          : extractFileSymbols(content, language);
        // In a file a private app's entry files reach, a module-level function exported only through a
        // wrapper call (`export const X = wrap(Impl)`) is an export. A copy: the cached record is per
        // file content and must not carry a decision that depends on the rest of the package.
        const promoteWrapped = publicEntries.appReached.has(file.relPath) && extracted.symbols.some((sym) => sym.seen_by === "local_helper" && sym.wrapped_as?.length);
        const extraction = promoteWrapped
          ? {
              ...extracted,
              symbols: extracted.symbols.map((sym) =>
                sym.seen_by === "local_helper" && sym.wrapped_as?.length
                  ? { ...sym, seen_by: "wrapped_export" as const, shape_form: "export_list" as const, own_name_exported: false }
                  : sym
              )
            }
          : extracted;
        if (promoteWrapped) {
          const byExportedName = new Map<string, string>();
          for (const sym of extraction.symbols) {
            if (sym.seen_by !== "wrapped_export") continue;
            for (const exportedAs of sym.wrapped_as ?? []) if (!byExportedName.has(exportedAs)) byExportedName.set(exportedAs, sym.name);
          }
          wrappedExportsByFile.set(file.relPath, byExportedName);
        }
        const cliEntries = language === "typescript" || language === "javascript" ? cliEntrySymbols(content) : new Map<string, CliFramework>();
        if (extraction.truncated) symbolFilesTruncated++;
        const isTsJs = language === "typescript" || language === "javascript";
        // A non-test file built on a test framework (a page object, a fixture) is test support.
        const importExclusion = isTsJs ? importRankExclusion(content) : undefined;
        // What 0.2.58's rules decide for one symbol. A symbol made visible by an
        // export shape (`seen_by`) is never eligible here: it goes through the
        // export gate below.
        const baselineOf = (sym: ExtractedSymbol) => {
          // Gate 3 eligibility: an export counts as a code-derived behavior only
          // when it is provably callable behavior surface — fn/class/method, or
          // a const the AST proved is a function. `.d.ts` declares types, not
          // behavior. (evidence is "hard" here by construction; role is "code"
          // because this whole branch is the code-file path.)
          const isDts = /\.d\.[cm]?ts$/.test(file.relPath);
          // Symbols in CI/test-infra paths are kept as nodes but excluded from the
          // behavior denominator (path-based; takes precedence over accessor rules).
          const isInfra = isNonProductPath(file.relPath);
          const isGeneratedSymbol = generatedCodeFiles.has(file.relPath);
          const callableKind =
            sym.symbol_kind === "function" || sym.symbol_kind === "class" || sym.symbol_kind === "method";
          const nonTsClassBehavior = sym.symbol_kind === "class" && language !== "typescript" && language !== "javascript";
          const behaviorCallableKind = sym.symbol_kind === "function" || sym.symbol_kind === "method" || sym.callable === true || nonTsClassBehavior;
          // Trivial accessors (Java getId/toString, Python __repr__) are real
          // symbols but carry no testable behavior — kept in the graph, dropped
          // from the denominator with disclosure so coverage is not under-claimed.
          const boilerplateName = language === "python" ? (sym.name.split(".").pop() ?? sym.name) : sym.name;
          const isBoilerplate =
            !isDts && !isInfra && !isGeneratedSymbol && callableKind && isBoilerplateSymbol(boilerplateName, language, sym.symbol_kind, sym.trivial_accessor);
          const callableBehaviorCandidate = !isDts && !isInfra && !isGeneratedSymbol && !isBoilerplate && behaviorCallableKind;
          const surfaceExclusionReason = callableBehaviorCandidate
            ? behaviorSurfaceExclusionReason(file.relPath, sym.name, sym.member_of)
            : null;
          const cliFramework = cliEntries.get(sym.name);
          const cliDenominatorOverride = Boolean(cliFramework) && callableBehaviorCandidate;
          const surfaceReason = nonTsClassBehavior
            ? "Non-TS class/constructor behavior surface — countable for language proof."
            : callableBehaviorCandidate && !surfaceExclusionReason
              ? behaviorSurfaceReason(file.relPath, sym.name, sym.member_of)
              : null;
          const publicApiEntry = callableBehaviorCandidate && !surfaceExclusionReason && publicEntries.baseline.has(file.relPath);
          const eligible =
            sym.seen_by === undefined && (cliDenominatorOverride || (callableBehaviorCandidate && (surfaceReason !== null || publicApiEntry)));
          return { isDts, isInfra, isGeneratedSymbol, isBoilerplate, callableBehaviorCandidate, surfaceExclusionReason, cliFramework, cliDenominatorOverride, surfaceReason, publicApiEntry, eligible };
        };
        // Export gate (TS/JS): a function 0.2.58 does not count is counted only
        // when it is public, not documented private and not trivial. Decided for
        // the whole file first, so a pass-through can ask whether its callee is
        // itself counted without depending on symbol order.
        const exportGate = new Map<string, ExportGate>();
        if (isTsJs) {
          const byName = new Map(extraction.symbols.map((sym) => [sym.name, sym] as const));
          const baseByName = new Map(extraction.symbols.map((sym) => [sym.name, baselineOf(sym)] as const));
          const aliasToName = new Map<string, string>();
          for (const sym of extraction.symbols) for (const alias of sym.aliases ?? []) if (!aliasToName.has(alias)) aliasToName.set(alias, sym.name);
          const provisional = new Map<string, ExportGate & { documentedPrivate: boolean; trivial: boolean; isPublic: boolean; candidate: boolean }>();
          for (const sym of extraction.symbols) {
            const base = baseByName.get(sym.name);
            if (!base || base.eligible || !base.callableBehaviorCandidate) continue;
            // Every public name is tried: a function exported under a behavior-like name counts like one declared with it.
            const aliasReason = base.surfaceExclusionReason
              ? null
              : ((sym.aliases ?? []).map((alias) => behaviorSurfaceReason(file.relPath, alias, sym.member_of)).find((reason) => reason !== null) ?? null);
            const surfaceReason = base.surfaceReason ?? aliasReason;
            const publicApiEntry = !base.surfaceExclusionReason && publicEntryFiles.has(file.relPath);
            const reached = (publicEntries.reached.has(file.relPath) || publicEntries.appReached.has(file.relPath)) && !base.surfaceExclusionReason;
            const libraryReach = reached && !base.cliDenominatorOverride && surfaceReason === null && !publicApiEntry;
            const isPublic = sym.seen_by !== "local_helper" && (base.cliDenominatorOverride || surfaceReason !== null || publicApiEntry || reached);
            // Already visible and still not public: 0.2.58's result stands, reason included.
            if (sym.seen_by === undefined && !isPublic) continue;
            const documentedPrivate = sym.documented_private === true;
            // A component that only hands its props on is plumbing only where app reach alone would count it.
            // A function counted by its name, its path, its place in an entry file, or a library's reach
            // (counted since 0.2.63) keeps its count: what is already counted is never re-judged.
            const appReachAlone =
              publicEntries.appReached.has(file.relPath) && !publicEntries.reached.has(file.relPath) && !base.surfaceExclusionReason &&
              surfaceReason === null && !publicApiEntry && !base.cliDenominatorOverride;
            const trivial = sym.trivial_body !== undefined && (sym.trivial_body !== "hands_props_on" || appReachAlone);
            provisional.set(sym.name, {
              counted: isPublic && !documentedPrivate && !trivial,
              surfaceReason,
              publicApiEntry,
              libraryReach,
              reasons: [],
              documentedPrivate,
              trivial,
              isPublic,
              candidate: isPublic && !documentedPrivate && !trivial && sym.pass_through !== undefined
            });
          }
          const passThroughTarget = (sym: ExtractedSymbol): string | null => {
            const pt = sym.pass_through;
            if (!pt) return null;
            if (pt.via === "free") {
              // Only a real top-level binding can be reached by a free call.
              const target = byName.get(pt.callee);
              const bound =
                target &&
                !target.member_of &&
                !target.unbound_name &&
                (target.shape_form === undefined || target.shape_form === "export_list" || target.shape_form === "literal_reference");
              return bound ? target.name : null;
            }
            if (sym.member_of) {
              const member = `${sym.member_of}.${pt.callee}`;
              return byName.has(member) ? member : (aliasToName.get(member) ?? null);
            }
            if (sym.shape_form === "literal_inline") return byName.get(pt.callee)?.shape_form === "literal_inline" ? pt.callee : null;
            return null;
          };
          const countedBeforePassThrough = (name: string): boolean => {
            const gated = provisional.get(name);
            return gated ? gated.counted && !gated.candidate : baseByName.get(name)?.eligible === true;
          };
          for (const sym of extraction.symbols) {
            const gated = provisional.get(sym.name);
            if (!gated) continue;
            const target = gated.candidate ? passThroughTarget(sym) : null;
            const passesStraightOn = target !== null && target !== sym.name && countedBeforePassThrough(target);
            const base = baseByName.get(sym.name);
            const reasons = sym.seen_by === "local_helper" ? ["not_exported"] : [
              ...(gated.documentedPrivate ? ["documented_private"] : []),
              ...(gated.trivial || passesStraightOn ? ["trivial_body"] : []),
              ...(gated.isPublic ? [] : [base?.surfaceExclusionReason ? "infra_behavior_surface" : "not_entry_point_adjacent"])
            ];
            exportGate.set(sym.name, {
              counted: gated.counted && !passesStraightOn,
              surfaceReason: gated.surfaceReason,
              publicApiEntry: gated.publicApiEntry,
              libraryReach: gated.libraryReach,
              reasons
            });
          }
        }
        for (const sym of extraction.symbols) {
          if (sym.seen_by === "local_helper" && symbolCount >= maxSymbols) continue; // never reported as a lost public symbol
          if (symbolCount >= maxSymbols) {
            symbolCapHit = true;
            warnings.push(`Symbol extraction cap (${maxSymbols}) reached; some code symbols omitted. Raise ORANGEPRO_MAX_SYMBOLS to include them.`);
            break;
          }
          const symId = `sym:${file.relPath}#${sym.name}`;
          const base = baselineOf(sym);
          const { isDts, isInfra, isGeneratedSymbol, isBoilerplate, callableBehaviorCandidate, surfaceExclusionReason, cliFramework } = base;
          const gate = exportGate.get(sym.name);
          const gateReasons = gate && !gate.counted ? gate.reasons : [];
          // SC-04: a Python class whose body only declares data decides nothing; it stays in the graph, uncounted.
          const pythonDataOnly = sym.symbol_kind === "class" && sym.seen_by !== "local_helper" && treeStructure?.pythonDataOnlyClasses?.includes(sym.name) === true;
          // Item 65: a Go `type` declaration (struct, interface, alias, func type) declares a shape and decides
          // nothing; its methods are symbols of their own and count on their own. Kept in the graph, uncounted.
          const goTypeDeclaration = language === "go" && sym.symbol_kind === "class";
          const dataOnlyClass = pythonDataOnly || goTypeDeclaration;
          const cliDenominatorOverride = !dataOnlyClass && base.cliDenominatorOverride && gateReasons.length === 0;
          const surfaceReason = dataOnlyClass ? null : gate ? (gate.counted ? gate.surfaceReason : null) : base.surfaceReason;
          const publicApiEntry = !dataOnlyClass && (gate ? gate.counted && gate.publicApiEntry : base.publicApiEntry);
          const eligible = !dataOnlyClass && (gate ? gate.counted : base.eligible);
          const countedByReach = !dataOnlyClass && gate?.counted === true && gate.libraryReach;
          const behaviorSurfaceExcluded = callableBehaviorCandidate && surfaceExclusionReason !== null && !cliDenominatorOverride && !countedByReach;
          const notEntryPointAdjacent = callableBehaviorCandidate && !eligible && !behaviorSurfaceExcluded && !dataOnlyClass;
          const rankingExclusion = builtInRankExclusion(file.relPath) ?? importExclusion;
          const pythonRankingExclusion = treeStructure?.pythonRankingExclusions?.find((candidate) => candidate.symbol === sym.name);
          if (sym.seen_by !== "local_helper" && (isBoilerplate || gateReasons[0] === "trivial_body")) excludedBoilerplate++;
          nodes.push(
            makeNode({
              kind: "CodeSymbol",
              external_id: symId,
              title: sym.name,
              properties: {
                symbol_kind: sym.symbol_kind,
                file: file.relPath,
                ...(sym.start_line ? { start_line: sym.start_line } : {}),
                ...(sym.end_line ? { end_line: sym.end_line } : {}),
                ...(sym.member_of ? { member_of: sym.member_of } : {}),
                ...(cliFramework ? { cli_entrypoint: true, entry_lane: "cli", cli_framework: cliFramework } : {}),
                ...(sym.callable !== undefined ? { callable_const: sym.callable } : {}),
                ...(sym.seen_by ? { seen_by: sym.seen_by } : {}),
                ...(sym.aliases?.length ? { aliases: sym.aliases } : {}),
                ...(cliDenominatorOverride
                  ? {
                      behavior_surface: "cli_command_entry",
                      denominator_reason_code: "cli_command_entry",
                      ...(surfaceExclusionReason ? { denominator_override_from: surfaceExclusionReason } : {})
                    }
                  : surfaceReason
                    ? { behavior_surface: "entrypoint_adjacent" }
                    : publicApiEntry
                      ? { behavior_surface: "public_api_entry" }
                      : countedByReach
                        ? { behavior_surface: publicEntries.reached.has(file.relPath) ? "library_reach" : "app_reach" }
                        : {}),
                ...(behaviorSurfaceExcluded ? { denominator_reason_code: "infra_behavior_surface" } : {}),
                ...(notEntryPointAdjacent ? { denominator_reason_code: "not_entry_point_adjacent" } : {}),
                ...(gateReasons.length > 0 ? { denominator_reason_code: gateReasons[0], not_counted_because: gateReasons } : {}),
                ...(dataOnlyClass ? { denominator_reason_code: goTypeDeclaration ? "type_declaration" : "data_only_class" } : {}),
                ...(pythonRankingExclusion
                  ? {
                      ranking_exclusion_code:
                        pythonRankingExclusion.code === "python_trivial_constructor" || pythonRankingExclusion.code === "python_trivial_thread_local_initializer"
                          ? "trivial_constructor"
                          : pythonRankingExclusion.code === "python_data_shape_declaration"
                            ? "data_shape_declaration"
                            : "enum_declaration",
                      ranking_exclusion_reason_code: pythonRankingExclusion.code,
                      ranking_exclusion_reason: pythonRankingExclusion.reason
                    }
                  : rankingExclusion
                  ? {
                      ranking_exclusion_reason_code: rankingExclusion.code,
                      ranking_exclusion_reason: rankingExclusion.reason
                    }
                  : {})
              },
              evidence_strength: "hard",
              review_status: "auto_detected",
              confidence: 1,
              provenance: prov(file.relPath),
              behavior_source: "code_export",
              denominator_eligible: eligible,
              denominator_reason: sym.seen_by === "local_helper"
                ? NOT_EXPORTED_REASON
                : isDts
                ? "Type declaration (.d.ts/.d.mts/.d.cts) — no runtime behavior to test."
                : isInfra
                  ? NON_PRODUCT_REASON
                  : isGeneratedSymbol
                  ? GENERATED_CODE_REASON
                  : isBoilerplate
                  ? BOILERPLATE_REASON
                  : goTypeDeclaration
                  ? TYPE_DECLARATION_REASON
                  : dataOnlyClass
                  ? DATA_ONLY_CLASS_REASON
                  : gateReasons[0] === "documented_private"
                  ? DOCUMENTED_PRIVATE_REASON
                  : gateReasons[0] === "trivial_body"
                  ? TRIVIAL_BODY_REASON
                  : cliDenominatorOverride
                    ? `Verified ${cliFramework} CLI command run() entry — countable behavior surface${surfaceExclusionReason ? `; overrides: ${surfaceExclusionReason}` : "."}`
                  : eligible && surfaceReason
                    ? surfaceReason
                    : publicApiEntry
                      ? "Callable export from a package public entry module — countable library behavior surface."
                    : countedByReach
                      ? publicEntries.reached.has(file.relPath)
                        ? LIBRARY_REACH_REASON
                        : APP_REACH_REASON
                    : behaviorSurfaceExcluded && surfaceExclusionReason
                      ? surfaceExclusionReason
                    : callableBehaviorCandidate
                      ? "Callable export is not API/service/route/job-adjacent — kept for grounding, excluded from the behavior denominator."
                      : sym.symbol_kind === "class"
                        ? "Exported class container — kept for grounding; methods/functions carry behavior in v1."
                        : "Exported const (not provably callable) — excluded from the denominator in v1."
            })
          );
          edges.push(
            makeEdge({
              from_external_id: symId,
              to_external_id: file.relPath,
              relationship_type: "DEFINED_IN",
              evidence_strength: "hard",
              review_status: "auto_detected",
              provenance: prov(file.relPath)
            })
          );
          codeSymbolIds.add(symId);
          const fileSyms = symbolsByFile.get(file.relPath);
          if (fileSyms) fileSyms.add(sym.name);
          else symbolsByFile.set(file.relPath, new Set([sym.name]));
          if (eligible) {
            const list = eligibleSymbolsByFile.get(file.relPath);
            if (list) list.push(sym.name);
            else eligibleSymbolsByFile.set(file.relPath, [sym.name]);
          }
          // Proof-edge eligibility: eligible OR not_entry_point_adjacent, but never infra
          // (behaviorSurfaceExcluded). Denominator-neutral — only the non-TS proof resolvers read it.
          if ((eligible || notEntryPointAdjacent) && sym.seen_by !== "local_helper") {
            const list = proofEligibleSymbolsByFile.get(file.relPath);
            if (list) list.push(sym.name);
            else proofEligibleSymbolsByFile.set(file.relPath, [sym.name]);
          }
          if (sym.seen_by !== "local_helper") symbolCount++;
        }
        const contractsForFile = behaviorContractsByFile.get(file.relPath) ?? [];
        const fileSymbols = symbolsByFile.get(file.relPath) ?? new Set<string>();
        for (const contract of contractsForFile) {
          const handlerName = handlerSymbolCandidates(contract).find((candidate) => fileSymbols.has(candidate));
          if (!handlerName) continue;
          const handlerId = `sym:${file.relPath}#${handlerName}`;
          if (!codeSymbolIds.has(handlerId)) continue;
          edges.push(
            makeEdge({
              from_external_id: contract.id,
              to_external_id: handlerId,
              relationship_type: "IMPLEMENTED_IN",
              evidence_strength: "hard",
              review_status: "auto_detected",
              provenance: prov(file.relPath)
            })
          );
          behaviorContractsHandlerEdges++;
        }
        // Call graph (TS/JS only): capture raw (caller, callee) pairs now while
        // the content is in hand; resolution to CodeSymbols runs after the import
        // graph is built (cross-file calls reuse its bindings + targets).
        // Skip non-product paths (test infra + .github CI) so the call graph
        // consumes only product behavior — same predicate that excludes those
        // symbols from the denominator.
        if ((language === "typescript" || language === "javascript") && !isNonProductFile(file.relPath)) {
          const tsx = /\.(tsx|jsx)$/.test(file.relPath);
          // Export-shape symbols: who may speak as a caller, which names are bound
          // by position (never the target of a same-file free call), and which
          // extra names resolve to them.
          const shapeCallerNames = new Set<string>();
          const existingSymbols = new Map<string, { kind: ExtractedSymbol["symbol_kind"]; callable: boolean }>();
          for (const sym of extraction.symbols) {
            if (sym.seen_by === undefined) existingSymbols.set(sym.name, { kind: sym.symbol_kind, callable: sym.callable === true });
            if (sym.shape_form === "member" || sym.shape_form === "prototype" || sym.shape_form === "literal_inline" || sym.shape_form === "unnamed_default") {
              shapeCallerNames.add(sym.name);
            }
            if (sym.shape_form === "literal_inline" || sym.shape_form === "unnamed_default") {
              addToSetMap(positionBoundByFile, file.relPath, sym.name);
            }
            if (sym.seen_by === "prototype_method") addToSetMap(prototypeMembersByFile, file.relPath, sym.name);
            if (sym.seen_by !== undefined) addToSetMap(newlyVisibleByFile, file.relPath, sym.name);
            if (sym.unbound_name) addToSetMap(unboundNamesByFile, file.relPath, sym.name);
            if (sym.own_name_exported === false) addToSetMap(ownNameNotExportedByFile, file.relPath, sym.name);
            // Keys of the exported object literal: an inline function under its key, a reference under each key it is written with.
            if (sym.shape_form === "literal_inline" || sym.shape_form === "literal_reference") {
              const keys = sym.shape_form === "literal_inline" ? [sym.name] : [...(sym.aliases ?? []), ...(sym.own_name_exported === false ? [] : [sym.name])];
              let byKey = literalKeysByFile.get(file.relPath);
              if (!byKey) literalKeysByFile.set(file.relPath, (byKey = new Map()));
              for (const key of keys) if (!byKey.has(key)) byKey.set(key, sym.name);
            }
            for (const alias of sym.aliases ?? []) {
              const aliases = sym.member_of ? memberAliasesByFile : exportAliasesByFile;
              let byAlias = aliases.get(file.relPath);
              if (!byAlias) aliases.set(file.relPath, (byAlias = new Map()));
              if (!byAlias.has(alias)) byAlias.set(alias, sym.name);
            }
          }
          if (content.includes("module.exports")) {
            const whole = wholeModuleExportName(ts.createSourceFile(file.relPath, content, ts.ScriptTarget.Latest, false, tsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
            if (whole) wholeModuleExportByFile.set(file.relPath, whole);
          }
          const calls = extractCalls(content, tsx, shapeCallerNames.size > 0 ? { names: shapeCallerNames, existing: existingSymbols } : undefined);
          if (calls.length > 0) rawCallsByFile.set(file.relPath, calls);
          if (extraction.not_supported?.length) notSupportedByFile.set(file.relPath, extraction.not_supported);
        } else if (treeStructure && !isNonProductFile(file.relPath)) {
          nonTsStructureByFile.set(file.relPath, { language, structure: treeStructure });
        }
      }
    }
  }

  // ---- Import graph (parse-only ts.resolveModuleName) — Gate 1 integration ----
  // (1) hard File->IMPORTS->File edges: a resolved internal import is a
  //     structural fact, not a guess;
  // (2) resolved test->source MAY_RELATE_TO candidates: the PRIMARY test<->source
  //     linkage, replacing the basename-stem guess. Still candidate (never proof):
  //     a resolved import proves the test file LOADS the module, not that it
  //     exercises + asserts a binding — that upgrade is the Phase-4 confirmer.
  //     Targets that are tests or test-support (mocks/fixtures/helpers) are
  //     excluded: exercising a helper is not coverage of production behavior.
  // (3) the per-axis resolver gate metrics, persisted with raw counts.
  // Tests with at least one RESOLVED internal runtime non-test import: the
  // resolver understood these files, so the stem fallback is suppressed even
  // when every target was support-filtered — a test that imports only helpers
  // must not get stem-linked to a module it never imports.
  const importResolvedTests = new Set<string>();
  let resolverMetrics: GateMetrics | undefined;
  if (readContent && resolveFiles.length > 0) {
    const relByAbs = new Map(resolveFiles.map((f) => [path.resolve(f.abs), f.rel]));
    const importGraph = buildImportGraph(
      resolveFiles.map((f) => ({ path: f.abs, role: f.role })),
      {
        repoRoot: root,
        resolverCache: opts.resolverCache,
        // Full walked set (incl. tsconfig/package.json/lockfiles + any extended JSON) drives
        // the resolver gate — a config edit anywhere must bust the cache (Codex 5.4.3).
        gateFiles: files.map((f) => path.resolve(root, f.relPath))
      }
    );
    resolverMetrics = importGraph.metrics;
    // Two independent dedups: a (type-only) import must still emit the IMPORTS
    // edge, while the SAME module pair reached later by a runtime import must
    // still produce the test->source linkage.
    const seenImports = new Set<string>();
    const tsImportFacts = new Map<string, GraphEdge>();
    const seenTestLinks = new Set<string>();
    // Per-file import bindings (local name → {imported, target file+abs}).
    // Runtime bindings resolve direct calls; type bindings resolve injected-field
    // type annotations. Namespace imports (`* as ns`) are kept separately for
    // import-scoped `ns.method()` MAY_CALL resolution.
    const importBindingsByFile = new Map<string, Map<string, { imported: string; targetRel: string; targetAbs: string }>>();
    const typeBindingsByFile = new Map<string, Map<string, { imported: string; targetRel: string; targetAbs: string }>>();
    const namespaceBindingsByFile = new Map<string, Map<string, { targetRel: string; targetAbs: string }>>();
    const externalRuntimeBindingsByFile = new Map<string, Set<string>>();
    for (const e of importGraph.edges) {
      const fromRel = relByAbs.get(path.resolve(e.from));
      if (fromRel && e.importKind === "runtime" && e.category === "bare-external") {
        let bindings = externalRuntimeBindingsByFile.get(fromRel);
        if (!bindings) externalRuntimeBindingsByFile.set(fromRel, (bindings = new Set()));
        for (const binding of e.bindings) bindings.add(binding.local);
      }
      if (!e.resolved || e.external || !e.target) continue;
      const targetRel = relByAbs.get(path.resolve(e.target));
      // Skip targets outside the scanned set (ignored/generated files): no node to link.
      if (!fromRel || !targetRel || fromRel === targetRel) continue;
      const targetAbs = path.resolve(e.target);
      for (const b of e.bindings) {
        if (e.importKind === "runtime") {
          if (b.imported === "*") {
            let ns = namespaceBindingsByFile.get(fromRel);
            if (!ns) namespaceBindingsByFile.set(fromRel, (ns = new Map()));
            if (!ns.has(b.local)) ns.set(b.local, { targetRel, targetAbs });
            continue;
          }
          let m = importBindingsByFile.get(fromRel);
          if (!m) importBindingsByFile.set(fromRel, (m = new Map()));
          if (!m.has(b.local)) m.set(b.local, { imported: b.imported, targetRel, targetAbs });
          continue;
        }
        if (b.imported === "*") continue;
        let tm = typeBindingsByFile.get(fromRel);
        if (!tm) typeBindingsByFile.set(fromRel, (tm = new Map()));
        if (!tm.has(b.local)) tm.set(b.local, { imported: b.imported, targetRel, targetAbs });
      }
      // A `require` binding resolves calls only: it adds no import fact and no test link.
      for (const b of e.requireBindings ?? []) {
        let m = importBindingsByFile.get(fromRel);
        if (!m) importBindingsByFile.set(fromRel, (m = new Map()));
        if (!m.has(b.local)) m.set(b.local, { imported: b.imported, targetRel, targetAbs });
      }
      const pairKey = `${fromRel}|${targetRel}`;
      if (!seenImports.has(pairKey)) {
        seenImports.add(pairKey);
        const importEdge = makeEdge({
            from_external_id: fromRel,
            to_external_id: targetRel,
            relationship_type: "IMPORTS",
            evidence_strength: "hard",
            review_status: "auto_detected",
            provenance: prov(fromRel)
          });
        edges.push(importEdge);
        tsImportFacts.set(pairKey, importEdge);
      }
      if (e.importKind === "runtime") {
        const importEdge = tsImportFacts.get(pairKey);
        for (const binding of e.bindings) {
          if (binding.imported === "*" || binding.imported === "default") continue;
          const targetId = `sym:${targetRel}#${binding.imported}`;
          if (!importEdge || !codeSymbolIds.has(targetId) || isNonProductFile(targetRel)) continue;
          const named = (importEdge.properties?.symbol_imports ?? []) as string[];
          if (!named.includes(targetId)) importEdge.properties = { ...importEdge.properties, symbol_imports: [...named, targetId] };
        }
      }
      if (e.fromRole === "test" && e.importKind === "runtime" && e.targetRole !== "test") {
        importResolvedTests.add(fromRel);
        if (!isTestSupportPath(targetRel) && !isNonProductFile(targetRel) && !seenTestLinks.has(pairKey)) {
          seenTestLinks.add(pairKey);
          candidate_edges.push(
            makeCandidateEdge({
              from_external_id: fromRel,
              to_external_id: targetRel,
              relationship_type: "MAY_RELATE_TO",
              evidence_strength: "candidate",
              reason: `Test resolved-imports this module ("${e.specifier}")`,
              confidence: 0.75,
              provenance: prov(fromRel)
            })
          );
        }
      }
    }
    const tts = importGraph.metrics.test_to_source;
    if (tts.n > 0 && tts.resolved / tts.n < 0.8) {
      warnings.push(
        `Static confirmation is not defensible for this scope (test->source resolution ${tts.pct}% < 80%); structural test<->source linkage is reported per-link only.`
      );
    }

    // ---- Call graph (Layer 1): symbol→symbol CALLS + MAY_CALL edges ----
    // STRUCTURAL CONTEXT ONLY — never coverage evidence, never fed to the
    // confirmer/denominator. Every endpoint is a KNOWN emitted CodeSymbol.
    //   hard CALLS (exact, no guessing):
    //     - free `bar()`      → same-file symbol, else an import-resolved binding
    //                            whose target file actually defines that name;
    //     - `this.bar()`      → a member of the caller's own class, same file;
    //     - `C.bar()` static  → a member of the same-file class `C`.
    //   candidate MAY_CALL (heuristic hint, tiered confidence, ambiguity → none):
    //     - 0.65 `obj.method()` → the ONLY emitted `*.method` member in the repo;
    //     - 0.55 `ns.method()`  → an export reachable from the namespace-imported module;
    //     - 0.45 `foo()`        → a barrel terminal traced by the resolver/export index.
    const seenCalls = new Set<string>();
    const seenMay = new Set<string>();
    const localHelperIds = new Set(nodes.filter((n) => n.properties.seen_by === "local_helper").map((n) => n.external_id));
    const emitCall = (callerId: string, calleeId: string, fromRel: string, callVia: string, resolution: string): void => {
      if (callerId === calleeId) return; // skip self-recursion edges
      const key = `${callerId}|${calleeId}`;
      if (seenCalls.has(key)) return;
      seenCalls.add(key);
      edges.push(
        makeEdge({
          from_external_id: callerId,
          to_external_id: calleeId,
          relationship_type: localHelperIds.has(callerId) || localHelperIds.has(calleeId) ? "HELPER_CALLS" : "CALLS",
          evidence_strength: "hard",
          review_status: "auto_detected",
          provenance: prov(fromRel),
          properties: {
            call_via: callVia,
            resolution
          }
        })
      );
    };
    // Heuristic edges are accumulated, then emitted AFTER all exact CALLS so an
    // exact pair always wins (a pair that is both stays hard, never duplicated).
    const mayCandidates: Array<{ callerId: string; calleeId: string; fromRel: string; confidence: number; reason: string }> = [];
    const queueMay = (callerId: string, calleeId: string, fromRel: string, confidence: number, reason: string): void => {
      if (callerId === calleeId) return;
      mayCandidates.push({ callerId, calleeId, fromRel, confidence, reason });
    };

    // Global index of emitted PRODUCT member methods by unqualified name — drives
    // the 0.65 unique-member tier (exactly one candidate, else no edge).
    const membersByMethod = new Map<string, string[]>();
    for (const n of nodes) {
      if (n.kind !== "CodeSymbol" || typeof n.properties.member_of !== "string") continue;
      const f = n.properties.file;
        if (typeof f === "string" && isNonProductFile(f)) continue; // infra/generated targets excluded
      const title = n.title ?? "";
      const dot = title.indexOf(".");
      if (dot < 0) continue;
      const method = title.slice(dot + 1);
      const list = membersByMethod.get(method);
      if (list) list.push(n.external_id);
      else membersByMethod.set(method, [n.external_id]);
    }
    // Resolve `name` exported from a (possibly barrel) module to an emitted,
    // non-infra terminal symbol id, or null. Direct local definition first,
    // else a deterministic resolver-backed barrel walk.
    // The emitted symbol a file exports as `name`: the symbol itself, or the one that carries `name` as an export alias.
    // The alias is asked first: `export { parseLoose as parse, parse as parseStrict }`
    // exports `parseLoose` under the name `parse`, whatever the local `parse` is.
    const exportedSymbolName = (targetRel: string, name: string): string | null => {
      if (name === WHOLE_MODULE_EXPORT) {
        const whole = wholeModuleExportByFile.get(targetRel);
        return whole && symbolsByFile.get(targetRel)?.has(whole) && !positionBoundByFile.get(targetRel)?.has(whole) ? whole : null;
      }
      const aliased = exportAliasesByFile.get(targetRel)?.get(name);
      if (aliased) return aliased;
      return symbolsByFile.get(targetRel)?.has(name) && !ownNameNotExportedByFile.get(targetRel)?.has(name) ? name : null;
    };
    const resolveModuleExport = (targetRel: string, targetAbs: string, name: string): string | null => {
    const direct = isNonProductFile(targetRel) ? null : exportedSymbolName(targetRel, name);
    if (direct) return `sym:${targetRel}#${direct}`;
      const w = walkBarrel(targetAbs, name);
      if (w.status !== "terminal" || !w.covered || !w.terminalFile || !w.terminalBinding) return null;
      const termRel = relByAbs.get(path.resolve(w.terminalFile));
    if (!termRel || isNonProductFile(termRel)) return null;
      return symbolsByFile.get(termRel)?.has(w.terminalBinding) ? `sym:${termRel}#${w.terminalBinding}` : null;
    };
    const resolveInjectedMember = (typeBinding: { imported: string; targetRel: string; targetAbs: string }, callee: string): { id: string; resolution: string } | null => {
      if (typeBinding.imported === "default" || typeBinding.imported === "*") return null;
      if (symbolsByFile.get(typeBinding.targetRel)?.has(typeBinding.imported) && !isNonProductFile(typeBinding.targetRel)) {
        const member = `${typeBinding.imported}.${callee}`;
        return symbolsByFile.get(typeBinding.targetRel)?.has(member) ? { id: `sym:${typeBinding.targetRel}#${member}`, resolution: "injected_import" } : null;
      }
      const w = walkBarrel(typeBinding.targetAbs, typeBinding.imported);
      if (w.status !== "terminal" || !w.covered || !w.terminalFile || !w.terminalBinding) return null;
      const termRel = relByAbs.get(path.resolve(w.terminalFile));
      if (!termRel || isNonProductFile(termRel)) return null;
      const member = `${w.terminalBinding}.${callee}`;
      return symbolsByFile.get(termRel)?.has(w.terminalBinding) && symbolsByFile.get(termRel)?.has(member) ? { id: `sym:${termRel}#${member}`, resolution: "injected_barrel" } : null;
    };

    // Render links (`<Name />`): only to a symbol that is a function, a class or a callable const.
    const seenRenders = new Set<string>();
    const functionLikeIds = new Set(
      nodes
        .filter((n) => n.kind === "CodeSymbol" && (n.properties.symbol_kind !== "const" || n.properties.callable_const === true))
        .map((n) => n.external_id)
    );
    for (const [rel, calls] of rawCallsByFile) {
      const localSyms = symbolsByFile.get(rel);
      if (!localSyms) continue; // file emitted no symbols → no caller can exist
      const imports = importBindingsByFile.get(rel);
      const typeImports = typeBindingsByFile.get(rel);
      const namespaces = namespaceBindingsByFile.get(rel);
      const externalRuntimeBindings = externalRuntimeBindingsByFile.get(rel);
      for (const c of calls) {
        if (!localSyms.has(c.caller)) continue; // caller must be an emitted symbol
        const callerId = `sym:${rel}#${c.caller}`;
        if (c.via === "render") {
          // `<Name />`: the same-file function of that name, the function a same-file wrapper hands
          // out under that name (`const Name = wrap(Impl)`), or what the import of that name resolves to.
          let targetId: string | null = null;
          let resolution = "same_file";
          if (localSyms.has(c.callee) && functionLikeIds.has(`sym:${rel}#${c.callee}`)) targetId = `sym:${rel}#${c.callee}`;
          else if (localSyms.has(c.callee) || !imports?.has(c.callee)) {
            const wrapped = wrappedExportsByFile.get(rel)?.get(c.callee);
            if (wrapped) targetId = `sym:${rel}#${wrapped}`;
          } else {
            const b = imports.get(c.callee)!;
            const exported = isNonProductFile(b.targetRel) ? null : (wrappedExportsByFile.get(b.targetRel)?.get(b.imported) ?? exportedSymbolName(b.targetRel, b.imported));
            if (exported) {
              targetId = `sym:${b.targetRel}#${exported}`;
              resolution = "import";
            }
          }
          if (targetId && targetId !== callerId && functionLikeIds.has(targetId) && !seenRenders.has(`${callerId}|${targetId}`)) {
            seenRenders.add(`${callerId}|${targetId}`);
            edges.push(
              makeEdge({
                from_external_id: callerId,
                to_external_id: targetId,
                relationship_type: "RENDERS",
                evidence_strength: "hard",
                review_status: "auto_detected",
                provenance: prov(rel),
                properties: { resolution }
              })
            );
          }
          continue;
        }
        if (c.via === "free") {
          if (localSyms.has(c.callee)) {
            // A position-bound symbol is not a module binding: a free `name()` calls something else.
            if (positionBoundByFile.get(rel)?.has(c.callee)) continue;
            // Nor is a symbol named by an export key. Callers 0.2.58 already links keep their
            // links; a newly visible caller does not add to that guess.
            if (unboundNamesByFile.get(rel)?.has(c.callee) && newlyVisibleByFile.get(rel)?.has(c.caller)) continue;
            emitCall(callerId, `sym:${rel}#${c.callee}`, rel, "free", "same_file"); // same-file
          } else {
            const b = imports?.get(c.callee);
            if (!b) continue;
            const exported = isNonProductFile(b.targetRel) ? null : exportedSymbolName(b.targetRel, b.imported);
          if (exported) {
              emitCall(callerId, `sym:${b.targetRel}#${exported}`, rel, "free", "import"); // exact: target defines it
            } else {
              // 0.45 — resolver-backed barrel terminal recovery.
              const w = walkBarrel(b.targetAbs, b.imported);
              if (w.status === "terminal" && w.covered && w.terminalFile && w.terminalBinding) {
                const termRel = relByAbs.get(path.resolve(w.terminalFile));
          if (termRel && !isNonProductFile(termRel) && symbolsByFile.get(termRel)?.has(w.terminalBinding)) {
                  queueMay(callerId, `sym:${termRel}#${w.terminalBinding}`, rel, 0.45, `Resolver-backed barrel MAY_CALL: call matched a terminal export through a barrel.`);
                }
              }
            }
          }
        } else if (c.via === "this") {
          const cls = c.caller.includes(".") ? c.caller.slice(0, c.caller.indexOf(".")) : "";
          if (c.sibling) {
            // Inline function of the exported object literal: `this.name()` is a sibling
            // property — another inline function, or a reference written under that key.
            const sibling = literalKeysByFile.get(rel)?.get(c.callee);
            if (sibling && localSyms.has(sibling)) emitCall(callerId, `sym:${rel}#${sibling}`, rel, "this", "same_file");
          } else if (cls) {
            const named = `${cls}.${c.callee}`;
            const member = localSyms.has(named) ? named : memberAliasesByFile.get(rel)?.get(named);
            if (member) emitCall(callerId, `sym:${rel}#${member}`, rel, "this", "same_file");
          }
        } else if (c.via === "static" && c.qualifier) {
          const member = `${c.qualifier}.${c.callee}`;
          if (localSyms.has(c.qualifier) && localSyms.has(member) && !prototypeMembersByFile.get(rel)?.has(member)) {
            emitCall(callerId, `sym:${rel}#${member}`, rel, "static", "same_file"); // exact: same-file class member
          } else {
            const ns = namespaces?.get(c.qualifier);
            const qImport = imports?.get(c.qualifier);
            if (ns) {
              // 0.55 — import-scoped: ns.method() → an export of the imported module.
              const calleeId = resolveModuleExport(ns.targetRel, ns.targetAbs, c.callee);
              if (calleeId) queueMay(callerId, calleeId, rel, 0.55, `Import-scoped MAY_CALL: ns.method() matched an export reachable from the imported module.`);
            } else if (qImport) {
              // 0.65 — IMPORT-ANCHORED unique member: the qualifier is imported, and
              // the only emitted `*.method` member is DEFINED IN that imported module.
              // Anchoring to the import kills generic-name noise (a local `x.get()`
              // has no import binding for `x`, so it never reaches here).
              const cands = membersByMethod.get(c.callee);
              if (cands && cands.length === 1 && cands[0].slice(4, cands[0].indexOf("#")) === qImport.targetRel) {
                queueMay(callerId, cands[0], rel, 0.65, `Imported-binding member match: the qualifier is imported from the module defining the only *.method symbol.`);
              }
            }
            if (externalRuntimeBindings?.has(c.qualifier)) {
              recordImportedStaticCallee(callerId, `${c.qualifier}.${c.callee}`);
            }
            // A non-imported (local/param) qualifier is NOT anchored — no edge. A
            // module-level built-in Map/Set is process memory, not an external
            // surface, so its `delete`/`clear` is not retained.
            if (!ns && !qImport && !c.inMemoryCollection) recordExternalCallee(callerId, `${c.qualifier}.${c.callee}`); // round two: retain by name
            // Retain the callee NAME as a fact on the caller (Fix B): `t.adminClient.
            // DeleteWorkflowExecution` is invisible as an edge (external interface) but
            // is exactly the kind of sink risk scoring must be able to see. Names only —
            // no node, no edge, no evidence claim.
          }
        } else if (c.via === "injected" && c.injectedType) {
          // Retain `this.<field>.<callee>` by name regardless of resolution: names are
          // facts, not evidence, and consequence signals need the callee even when the
          // injected type never resolves (round two — TS parity with Go).
          recordExternalCallee(callerId, `this.${c.qualifier ?? c.injectedType}.${c.callee}`);
          const typeBinding = typeImports?.get(c.injectedType) ?? imports?.get(c.injectedType);
          if (typeBinding) {
            const targetMember = resolveInjectedMember(typeBinding, c.callee);
            if (targetMember) emitCall(callerId, targetMember.id, rel, "injected", targetMember.resolution);
            continue;
          }
          const member = `${c.injectedType}.${c.callee}`;
          if (localSyms.has(c.injectedType) && localSyms.has(member)) {
            emitCall(callerId, `sym:${rel}#${member}`, rel, "injected", "same_file_type");
          }
        }
      }
    }
    // Emit MAY_CALL — skip any pair already a hard CALLS, dedup among themselves.
    for (const m of mayCandidates) {
      const key = `${m.callerId}|${m.calleeId}`;
      if (seenCalls.has(key) || seenMay.has(key)) continue;
      seenMay.add(key);
      candidate_edges.push(
        makeCandidateEdge({
          from_external_id: m.callerId,
          to_external_id: m.calleeId,
          relationship_type: "MAY_CALL",
          evidence_strength: "weak",
          reason: m.reason,
          confidence: m.confidence,
          provenance: prov(m.fromRel)
        })
      );
    }
  }

  // ---- Non-TS structural imports/calls (Layer 1) ----
  // Tree-sitter languages do not feed the TS resolver/confirmer. These edges are
  // structural context only, emitted only when both endpoints are known and the
  // language convention resolves without ambiguity. Ambiguous modules underlink.
  let goProofConfirmedPairs = 0;
  let goProofAttempted = 0;
  let javaProofConfirmedPairs = 0;
  let javaProofAttempted = 0;
  let pythonProofConfirmedPairs = 0;
  let pythonProofAttempted = 0;
  let pythonDependencyEdges = 0;
  let pythonEndpointReachablePromoted = 0;
  let pythonStructuralContainersExcluded = 0;
  if (nonTsStructureByFile.size > 0) {
    const nodeByExternalId = new Map(nodes.map((n) => [n.external_id, n]));
    const codeFilesByLanguage = new Map<string, Set<string>>();
    const javaClassByFqn = new Map<string, string>();
    const javaClassFilesByFqn = new Map<string, Set<string>>();
    const kotlinSymbolByFqn = new Map<string, Set<string>>();
    const phpClassByFqn = new Map<string, string>();
    const csharpFilesByNamespace = new Map<string, Set<string>>();
    const csharpClassByFqn = new Map<string, Set<string>>();
    const csharpUsingNamespacesByFile = new Map<string, Set<string>>();
    const rustModuleToFiles = new Map<string, Set<string>>();
    const pythonModuleToFiles = new Map<string, Set<string>>();
    const goFilesByDir = new Map<string, string[]>();
    const addMulti = <T>(map: Map<string, Set<T>>, key: string, value: T): void => {
      let set = map.get(key);
      if (!set) map.set(key, (set = new Set()));
      set.add(value);
    };
    const rustSourceRoots = files
      .filter((f) => /\.rs$/i.test(f.relPath) && (baseName(f.relPath) === "main.rs" || baseName(f.relPath) === "lib.rs"))
      .map((f) => dirOf(f.relPath))
      .sort((a, b) => b.length - a.length);
    const rustSourceRootFor = (rel: string): string | undefined => rustSourceRoots.find((r) => (r ? rel.startsWith(`${r}/`) : true));
    const rustModulePath = (sourceRoot: string, rel: string): string | null => {
      const moduleRel = sourceRoot ? rel.slice(sourceRoot.length + 1) : rel;
      const withoutExt = moduleRel.replace(/\.rs$/i, "");
      if (withoutExt === "lib" || withoutExt === "main") return "crate";
      if (withoutExt.endsWith("/mod")) {
        const parent = withoutExt.slice(0, -"/mod".length);
        return parent ? `crate.${parent.split("/").join(".")}` : "crate";
      }
      if (withoutExt) return `crate.${withoutExt.split("/").join(".")}`;
      return null;
    };
    const rustMapKey = (sourceRoot: string, modulePath: string): string => `${sourceRoot}\0${modulePath}`;
    const uniqueRustModuleTarget = (fromRel: string, modulePath: string): string | null => {
      const sourceRoot = rustSourceRootFor(fromRel);
      return sourceRoot === undefined ? null : uniqueMapTarget(rustModuleToFiles, rustMapKey(sourceRoot, modulePath));
    };
    for (const [rel, { language, structure }] of nonTsStructureByFile) {
      let byLang = codeFilesByLanguage.get(language);
      if (!byLang) codeFilesByLanguage.set(language, (byLang = new Set()));
      byLang.add(rel);
      if (language === "go") {
        const d = dirOf(rel);
        const list = goFilesByDir.get(d);
        if (list) list.push(rel);
        else goFilesByDir.set(d, [rel]);
      }
      if (language === "java" && structure.packageName) {
        for (const name of symbolsByFile.get(rel) ?? []) {
          const node = nodeByExternalId.get(`sym:${rel}#${name}`);
          if (node?.properties.symbol_kind === "class") {
            javaClassByFqn.set(`${structure.packageName}.${name}`, rel);
            addMulti(javaClassFilesByFqn, `${structure.packageName}.${name}`, rel);
          }
        }
      }
      if (language === "kotlin" && structure.packageName) {
        for (const name of structure.topLevelSymbols ?? []) {
          if (!symbolsByFile.get(rel)?.has(name)) continue;
          addMulti(kotlinSymbolByFqn, `${structure.packageName}.${name}`, rel);
        }
      }
      if (language === "php" && structure.moduleName) {
        for (const name of symbolsByFile.get(rel) ?? []) {
          const node = nodeByExternalId.get(`sym:${rel}#${name}`);
          if (node?.properties.symbol_kind === "class") phpClassByFqn.set(`${structure.moduleName}\\${name}`, rel);
        }
      }
      if (language === "csharp" && structure.moduleName) {
        addMulti(csharpFilesByNamespace, structure.moduleName, rel);
        for (const name of symbolsByFile.get(rel) ?? []) {
          const node = nodeByExternalId.get(`sym:${rel}#${name}`);
          if (node?.properties.symbol_kind === "class") addMulti(csharpClassByFqn, `${structure.moduleName}.${name}`, rel);
        }
      }
      if (language === "rust") {
        const sourceRoot = rustSourceRootFor(rel);
        const modulePath = sourceRoot === undefined ? null : rustModulePath(sourceRoot, rel);
        if (sourceRoot !== undefined && modulePath) addMulti(rustModuleToFiles, rustMapKey(sourceRoot, modulePath), rel);
      }
      if (language === "python") {
        const withoutExt = rel.replace(/\.py$/i, "");
        const parts = withoutExt.endsWith("/__init__") ? withoutExt.slice(0, -"/__init__".length).split("/") : withoutExt.split("/");
        for (let i = 0; i < parts.length; i++) {
          const mod = parts.slice(i).join(".");
          if (!mod) continue;
          let set = pythonModuleToFiles.get(mod);
          if (!set) pythonModuleToFiles.set(mod, (set = new Set()));
          set.add(rel);
        }
      }
    }

    type NonTsImportBinding = { targetRel?: string; targetDir?: string; imported?: string; module?: string; kind: "module" | "named" };
    const importBindingsByFile = new Map<string, Map<string, NonTsImportBinding>>();
    const seenImports = new Set(edges.filter((e) => e.relationship_type === "IMPORTS").map((e) => `${e.from_external_id}|${e.to_external_id}`));
    const nonTsImportFacts = new Map(edges.filter((e) => e.relationship_type === "IMPORTS").map((e) => [`${e.from_external_id}|${e.to_external_id}`, e]));
    const seenCalls = new Set(edges.filter((e) => e.relationship_type === "CALLS").map((e) => `${e.from_external_id}|${e.to_external_id}`));

    const emitImport = (fromRel: string, targetRel: string): void => {
      if (fromRel === targetRel || !codeFileSet.has(targetRel) || isNonProductFile(targetRel)) return;
      const key = `${fromRel}|${targetRel}`;
      if (seenImports.has(key)) return;
      seenImports.add(key);
      const importEdge = makeEdge({
          from_external_id: fromRel,
          to_external_id: targetRel,
          relationship_type: "IMPORTS",
          evidence_strength: "hard",
          review_status: "auto_detected",
          provenance: prov(fromRel)
        });
      edges.push(importEdge);
      nonTsImportFacts.set(key, importEdge);
    };
    const emitCall = (callerId: string, calleeId: string, fromRel: string): void => {
      if (callerId === calleeId || !codeSymbolIds.has(callerId) || !codeSymbolIds.has(calleeId)) return;
      const key = `${callerId}|${calleeId}`;
      if (seenCalls.has(key)) return;
      seenCalls.add(key);
      edges.push(
        makeEdge({
          from_external_id: callerId,
          to_external_id: calleeId,
          relationship_type: "CALLS",
          evidence_strength: "hard",
          review_status: "auto_detected",
          provenance: prov(fromRel),
          properties: {
            call_via: "language_convention",
            resolution: "tree_sitter_exact"
          }
        })
      );
    };
    const addImportBinding = (
      fromRel: string,
      local: string,
      target: { targetRel?: string; targetDir?: string },
      imported: string | undefined,
      kind: "module" | "named",
      module?: string
    ): void => {
      let map = importBindingsByFile.get(fromRel);
      if (!map) importBindingsByFile.set(fromRel, (map = new Map()));
      if (!map.has(local)) map.set(local, { ...target, imported, kind, module });
    };
    const uniquePythonModule = (mod: string): string | null => {
      const set = pythonModuleToFiles.get(mod);
      return set?.size === 1 ? [...set][0] : null;
    };
    const resolveRelativePython = (fromRel: string, mod: string): string | null => {
      const m = mod.match(/^(\.+)(.*)$/);
      if (!m) return null;
      const up = m[1].length - 1;
      const tail = m[2].replace(/^\./, "").split(".").filter(Boolean);
      const base = dirOf(fromRel).split("/").filter(Boolean);
      if (up > base.length) return null;
      const parts = base.slice(0, base.length - up).concat(tail);
      const file = `${parts.join("/")}.py`;
      const init = `${parts.join("/")}/__init__.py`;
      if (codeFileSet.has(file)) return file;
      if (codeFileSet.has(init)) return init;
      return null;
    };
    const resolvePythonImport = (fromRel: string, mod: string): string | null => (mod.startsWith(".") ? resolveRelativePython(fromRel, mod) : uniquePythonModule(mod));
    const pythonModulePresentInRepo = (mod: string): boolean => {
      if (!mod || mod.startsWith(".")) return true;
      const modulePath = mod.replace(/\./g, "/");
      const prefixes = [modulePath, `src/${modulePath}`];
      return [...codeFileSet].some((file) => prefixes.some((prefix) => file === `${prefix}.py` || file.startsWith(`${prefix}/`)));
    };
    const resolveRelativeModule = (fromRel: string, mod: string, exts: string[]): string | null => {
      const raw = mod.replace(/^\.\//, "");
      const base = path.posix.normalize(path.posix.join(dirOf(fromRel), raw));
      if (base.startsWith("../")) return null;
      for (const ext of exts) {
        const file = base.endsWith(ext) ? base : `${base}${ext}`;
        if (codeFileSet.has(file) && !isNonProductFile(file)) return file;
      }
      for (const ext of exts) {
        const file = `${base}/index${ext}`;
        if (codeFileSet.has(file) && !isNonProductFile(file)) return file;
      }
      return null;
    };
    const uniqueMapTarget = (map: Map<string, Set<string>>, key: string): string | null => {
      const matches = [...(map.get(key) ?? [])].filter((f) => !isNonProductFile(f));
      return matches.length === 1 ? matches[0] : null;
    };
    const symbolKind = (rel: string, name: string): unknown => nodeByExternalId.get(`sym:${rel}#${name}`)?.properties.symbol_kind;
    const guardedMemberTarget = (targetRel: string | undefined, className: string, methodName: string): string | null => {
      if (!targetRel || !symbolsByFile.get(targetRel)?.has(methodName)) return null;
      const classes = [...(symbolsByFile.get(targetRel) ?? [])].filter((name) => symbolKind(targetRel, name) === "class");
      if (classes.length !== 1 || classes[0] !== className) return null;
      return symbolKind(targetRel, methodName) === "method" ? targetRel : null;
    };
    const pythonQualifiedMemberId = (targetRel: string | undefined, className: string, methodName: string): string | null => {
      if (!targetRel) return null;
      const member = `${className}.${methodName}`;
      return symbolsByFile.get(targetRel)?.has(member) && symbolKind(targetRel, member) === "method"
        ? `sym:${targetRel}#${member}`
        : null;
    };
    const shouldRetainPythonImportedSink = (binding: NonTsImportBinding, callee: string): boolean => {
      if (!/^(?:delete|destroy|purge|drop|erase|wipe|truncate|terminate|revoke|remove|replace|overwrite)/i.test(callee)) return false;
      const topModule = (binding.module ?? "").replace(/^\.+/, "").split(".")[0]?.toLowerCase();
      if (new Set(["os", "pathlib", "shutil", "tempfile"]).has(topModule ?? "")) return false;
      const moduleName = (binding.module ?? "").toLowerCase();
      const owner = binding.imported ?? "";
      return /(?:^|[._])(db|database|model|orm|prisma|repo|repository|record|redis|mongo|sql|store|storage|table)(?:$|[._])/.test(moduleName)
        || /(?:Model|Repository|Repo|Store|Client|Table|Database|DB)$/.test(owner);
    };
    const shouldRetainPythonReceiverFieldSink = (qualifier: string, callee: string): boolean => {
      if (!/^(?:delete|destroy|purge|drop|erase|wipe|truncate|terminate|revoke|remove|replace|overwrite)/i.test(callee)) return false;
      if (/^(?:deleted|purged|dropped|destroyed|removed)[A-Za-z0-9_]*$/i.test(callee)) return false;
      const tokens = qualifier
        .replace(/\([^)]*\)/g, "")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      return tokens.some((token) => new Set([
        "db", "database", "model", "orm", "prisma", "repo", "repository", "record", "redis",
        "mongo", "sql", "session", "store", "storage", "table"
      ]).has(token));
    };
    const isPythonConstructorTerminal = (callee: string, chain: string): boolean => {
      const destructive = /^(?:delete(?!d)|purge|drop|destroy)[A-Za-z0-9_]*$/i.test(callee)
        && !/^(?:deleted|purged|dropped|destroyed)[A-Za-z0-9_]*$/i.test(callee);
      const receiverFields = chain
        .slice(0, chain.lastIndexOf("."))
        .replace(/^[A-Z][A-Za-z0-9_]*\([^()]*\)\.?/, "")
        .split(".")
        .filter(Boolean);
      const persistentRemove = /^remove[A-Za-z0-9_]*$/i.test(callee)
        && receiverFields.some((attribute) => /(?:store|client|db|repo|repository|persistence|manager|queue|bucket|index|table|storage|dao)/i.test(attribute));
      return destructive || persistentRemove;
    };
    const resolvePythonConstructorBinding = (fromRel: string, local: string): string | null => {
      if (symbolKind(fromRel, local) === "class") return `sym:${fromRel}#${local}`;
      const binding = importBindingsByFile.get(fromRel)?.get(local);
      if (!binding || binding.kind !== "named" || !binding.targetRel || !binding.imported || isNonProductFile(binding.targetRel)) return null;
      return symbolKind(binding.targetRel, binding.imported) === "class" ? `sym:${binding.targetRel}#${binding.imported}` : null;
    };
    const guardedCsharpMemberTarget = (fromRel: string, className: string, methodName: string): string | null => {
      const ownNamespace = nonTsStructureByFile.get(fromRel)?.structure.moduleName;
      const namespaces = new Set([...(ownNamespace ? [ownNamespace] : []), ...(csharpUsingNamespacesByFile.get(fromRel) ?? [])]);
      const matches = [...namespaces]
        .map((ns) => guardedMemberTarget(uniqueMapTarget(csharpClassByFqn, `${ns}.${className}`) ?? undefined, className, methodName))
        .filter((v): v is string => Boolean(v));
      return [...new Set(matches)].length === 1 ? matches[0] : null;
    };
    const resolveRustImport = (fromRel: string, mod: string): string | null => {
      if (mod.startsWith("./")) return resolveRelativeModule(fromRel, mod, [".rs"]);
      const target = uniqueRustModuleTarget(fromRel, mod);
      if (target) return target;
      const parts = mod.split(".").filter(Boolean);
      if (parts.length > 1) return uniqueRustModuleTarget(fromRel, parts.slice(0, -1).join("."));
      return null;
    };
    const goModuleForDir = (dir: string): { dir: string; module: string } | null => {
      for (;;) {
        const module = goModulesByDir.get(dir);
        if (module) return { dir, module };
        if (!dir) return null;
        dir = dirOf(dir);
      }
    };
    const goModuleForFile = (rel: string): { dir: string; module: string } | null => goModuleForDir(dirOf(rel));
    const resolveGoImportDir = (fromRel: string, mod: string): string | null => {
      const owner = goModuleForFile(fromRel);
      if (!owner || !mod.startsWith(`${owner.module}/`)) return null;
      const moduleRel = mod.slice(owner.module.length + 1);
      const dir = path.posix.normalize(owner.dir ? path.posix.join(owner.dir, moduleRel) : moduleRel);
      if (dir.startsWith("../") || (owner.dir && dir !== owner.dir && !dir.startsWith(`${owner.dir}/`))) return null;
      if (goModuleForDir(dir)?.module !== owner.module) return null;
      const filesInPackage = (goFilesByDir.get(dir) ?? []).filter((f) => !isNonProductFile(f));
      return filesInPackage.length > 0 ? dir : null;
    };
    const uniqueGoPackageSymbol = (dir: string, name: string): string | null => {
      const matches = (goFilesByDir.get(dir) ?? []).filter((f) => !isNonProductFile(f) && symbolsByFile.get(f)?.has(name));
      return matches.length === 1 ? matches[0] : null;
    };
    const eligibleGoSymbol = (targetRel: string | null, name: string): string | null => {
      if (!targetRel || !(proofEligibleSymbolsByFile.get(targetRel) ?? []).includes(name)) return null;
      const symId = `sym:${targetRel}#${name}`;
      return codeSymbolIds.has(symId) ? symId : null;
    };
    /**
     * ALL package method symbols whose bare name is `bareName` — receiver-qualified
     * `Recv.M` hits plus bare-named ones (underivable receiver). Go method symbols
     * are minted qualified (engine `goReceiverBaseName`), so a bare test callee maps
     * back through this. Same-named FREE functions never appear (kind-filtered):
     * the mutator's receiver-exact `--recv` match means a free fn can never be
     * mutated in a method attempt.
     */
    const goPackageMethodHits = (dir: string, bareName: string): Array<{ file: string; qualified: string }> => {
      const suffix = `.${bareName}`;
      const hits: Array<{ file: string; qualified: string }> = [];
      for (const f of goFilesByDir.get(dir) ?? []) {
        if (isNonProductFile(f)) continue;
        for (const n of symbolsByFile.get(f) ?? []) {
          if ((n === bareName || n.endsWith(suffix)) && symbolKind(f, n) === "method") hits.push({ file: f, qualified: n });
        }
      }
      return hits;
    };
    /**
     * Receiver type pinned from a constructor's DECLARED result: `p := New(...)` →
     * New's single `T`/`*T` result base name (engine `goCtorResults`, structurally
     * capturable results only). Undefined — never a guess — when the ctor is not
     * package-unique or its result was not capturable (multi-return, interface,
     * qualified, generic): receiver pinning must fail closed.
     */
    const goCtorResultType = (dir: string, ctorName: string): string | undefined => {
      const ctorFile = uniqueGoPackageSymbol(dir, ctorName);
      if (!ctorFile) return undefined;
      return nonTsStructureByFile.get(ctorFile)?.structure.goCtorResults?.[ctorName];
    };
    const eligiblePythonSymbol = (targetRel: string | null, name: string): string | null => {
      if (!targetRel || !(proofEligibleSymbolsByFile.get(targetRel) ?? []).includes(name)) return null;
      const symId = `sym:${targetRel}#${name}`;
      return codeSymbolIds.has(symId) ? symId : null;
    };
    const uniqueJavaClass = (packageName: string | undefined, className: string): string | null => {
      return packageName ? uniqueMapTarget(javaClassFilesByFqn, `${packageName}.${className}`) : null;
    };
    const javaClassDeclaresMethod = (targetRel: string, className: string, methodName: string): boolean => {
      return Boolean(nonTsStructureByFile.get(targetRel)?.structure.javaClasses?.some((c) => c.name === className && c.methods.includes(methodName)));
    };
    const eligibleJavaSymbol = (targetRel: string | null, name: string, expectedKind: "class" | "method"): string | null => {
      if (!targetRel || !(proofEligibleSymbolsByFile.get(targetRel) ?? []).includes(name)) return null;
      if (symbolKind(targetRel, name) !== expectedKind) return null;
      const symId = `sym:${targetRel}#${name}`;
      return codeSymbolIds.has(symId) ? symId : null;
    };
    const resolveGoProofTarget = (testRel: string, structure: TreeSitterStructure, qualifier: string | undefined, callee: string, shadowed: Set<string>, receiverLocal?: boolean, receiverCtor?: string): string | null => {
      if (!qualifier) {
        if (shadowed.has(callee) || structure.packageName?.endsWith("_test")) return null;
        return eligibleGoSymbol(uniqueGoPackageSymbol(dirOf(testRel), callee), callee);
      }
      const rootQualifier = qualifier.split(".")[0];
      // Receiver-local METHOD call `p.M()`: the qualifier `p` is a LOCAL by design
      // (declared `p := New(...)`), so this must be checked BEFORE the qualifier-shadow
      // guard (which exists to reject package-func names shadowed by locals, not receivers).
      // Resolve the bare callee among the package's receiver-qualified method symbols
      // (`Recv.M`):
      //   - ONE method named M package-wide → take it (the #212 unique-name behavior;
      //     the mutator's `--recv` exact match keeps the mutation on that receiver).
      //   - MULTIPLE methods named M → pin the receiver TYPE from the constructor's
      //     DECLARED result (`p := New(...)` → goCtorResultType, structurally provable
      //     results only) and require exactly one `pin.M` hit; no provable pin → refuse
      //     (the pre-pinning fail-closed behavior).
      // The pin SELECTS only — it never rejects the unique candidate (an interface- or
      // alias-returning ctor would name an abstraction, not a receiver, and a wrong
      // selection is fail-safe anyway: the frozen oracle only fails closed in the
      // survive direction). Callee and ctor both honor shadowing.
      if (receiverLocal && !shadowed.has(callee) && !structure.packageName?.endsWith("_test")) {
        const hits = goPackageMethodHits(dirOf(testRel), callee);
        if (hits.length === 1) return eligibleGoSymbol(hits[0].file, hits[0].qualified);
        const pinned = receiverCtor && !shadowed.has(receiverCtor) ? goCtorResultType(dirOf(testRel), receiverCtor) : undefined;
        if (!pinned) return null;
        const match = hits.filter((h) => h.qualified === `${pinned}.${callee}`);
        return match.length === 1 ? eligibleGoSymbol(match[0].file, match[0].qualified) : null;
      }
      if (shadowed.has(rootQualifier)) return null;
      const binding = structure.imports.find((i) => i.local === rootQualifier && i.kind === "module");
      const targetDir = binding ? resolveGoImportDir(testRel, binding.module) : null;
      return targetDir ? eligibleGoSymbol(uniqueGoPackageSymbol(targetDir, callee), callee) : null;
    };
    const resolveJavaProofTarget = (structure: TreeSitterStructure, proof: NonNullable<TreeSitterStructure["javaProofCalls"]>[number]): string | null => {
      if (new Set(proof.shadowed).has(proof.className)) return null;
      const targetRel = uniqueJavaClass(structure.packageName, proof.className);
      if (proof.target_kind === "constructor") return eligibleJavaSymbol(targetRel, proof.className, "class");
      if (!targetRel || !javaClassDeclaresMethod(targetRel, proof.className, proof.callee)) return null;
      return eligibleJavaSymbol(targetRel, proof.callee, "method");
    };
    const pythonQualifierRoot = (qualifier: string): string => /^([A-Za-z_]\w*)/.exec(qualifier.split(".")[0] ?? qualifier)?.[1] ?? qualifier;
    const pythonProofImportBinding = (
      testRel: string,
      structure: TreeSitterStructure,
      local: string
    ): { targetRel?: string; imported?: string; kind: "module" | "named" } | null | undefined => {
      const all = structure.imports.filter((i) => i.local === local);
      if (all.length === 0) return undefined;
      // R11.4: the same import repeated (typically inside several test functions)
      // is one binding. Only bindings that differ in module, name or kind are ambiguous.
      const matches = [...new Map(all.map((i) => [`${i.kind}|${i.module}|${i.imported ?? ""}`, i])).values()];
      if (matches.length > 1) return null;
      const binding = matches[0];
      if (!binding) return null;
      const targetRel = resolvePythonImport(testRel, binding.module) ?? undefined;
      return { targetRel, imported: binding.imported, kind: binding.kind };
    };
    // R12.4: the module that `fromRel` re-exports `name` from, via exactly one
    // explicit, unaliased `from X import name` (identical repeats count once). Any
    // other binding of that local name in the module makes it ambiguous.
    const pythonReExportTerminal = (fromRel: string, name: string): string | null => {
      const exportStructure = nonTsStructureByFile.get(fromRel)?.structure;
      if (!exportStructure) return null;
      const sameName = exportStructure.imports.filter((c) => c.local === name);
      const exports = [...new Map(sameName.filter((c) => c.kind === "named" && c.imported === name).map((c) => [c.module, c])).values()];
      if (exports.length !== 1 || sameName.some((c) => !(c.kind === "named" && c.imported === name))) return null;
      const terminal = resolvePythonImport(fromRel, exports[0]!.module);
      return terminal && terminal !== fromRel && !isNonProductFile(terminal) ? terminal : null;
    };
    const pythonSymbolOrReExport = (targetRel: string, name: string): string | null => {
      if (symbolKind(targetRel, name) !== undefined) return eligiblePythonSymbol(targetRel, name);
      const terminal = pythonReExportTerminal(targetRel, name);
      return terminal ? eligiblePythonSymbol(terminal, name) : null;
    };
    // R12.3: the in-repo module file a dotted qualifier names. `from pkg import mod`
    // (pkg does not define `mod`, and `pkg.mod` is a module) is a module binding, and
    // `m.sub.f()` resolves `m` + `.sub` instead of looking `f` up in `m` itself.
    // undefined = the root is not a module binding (callers keep the class path);
    // null = a module binding whose dotted path is not an in-repo module (fail closed).
    const pythonQualifiedModuleFile = (testRel: string, structure: TreeSitterStructure, qualifier: string): string | null | undefined => {
      if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(qualifier)) return undefined;
      const parts = qualifier.split(".");
      const root = parts[0]!;
      const matches = [...new Map(structure.imports.filter((i) => i.local === root)
        .map((i) => [`${i.kind}|${i.module}|${i.imported ?? ""}`, i])).values()];
      if (matches.length === 0) return undefined;
      if (matches.length > 1) return null;
      const binding = matches[0]!;
      const join = (base: string, tail: string): string => (base.endsWith(".") ? `${base}${tail}` : `${base}.${tail}`);
      let rootModule: string;
      if (binding.kind === "module") rootModule = binding.module;
      else {
        if (binding.imported !== root) return undefined;
        const packageRel = resolvePythonImport(testRel, binding.module);
        const submodule = join(binding.module, root);
        if (!resolvePythonImport(testRel, submodule) || (packageRel && symbolKind(packageRel, root) !== undefined)) return undefined;
        rootModule = submodule;
      }
      const modulePath = parts.length > 1 ? join(rootModule, parts.slice(1).join(".")) : rootModule;
      return resolvePythonImport(testRel, modulePath);
    };
    const resolvePythonClassExport = (fromRel: string, targetRel: string | undefined, className: string): { targetRel: string; className: string } | null => {
      if (!targetRel || isNonProductFile(targetRel)) return null;
      if (symbolKind(targetRel, className) === "class") return { targetRel, className };
      // One explicit, unique re-export hop only. The export must bind the same
      // class name (no aliases/wildcards), and its terminal must be in-repo.
      const exportStructure = nonTsStructureByFile.get(targetRel)?.structure;
      const exports = (exportStructure?.imports ?? []).filter(
        (candidate) => candidate.kind === "named" && candidate.local === className && candidate.imported === className
      );
      if (exports.length !== 1) return null;
      const terminalRel = resolvePythonImport(targetRel, exports[0]!.module);
      return terminalRel && terminalRel !== targetRel && !isNonProductFile(terminalRel) && symbolKind(terminalRel, className) === "class"
        ? { targetRel: terminalRel, className }
        : null;
    };
    const resolvePythonClassTarget = (
      testRel: string,
      structure: TreeSitterStructure,
      classLocal: string
    ): { targetRel: string; className: string } | null => {
      const binding = pythonProofImportBinding(testRel, structure, classLocal);
      if (!binding) return null;
      if (binding.kind !== "named" || !binding.targetRel || !binding.imported || isNonProductFile(binding.targetRel)) return null;
      // An aliased import is exact only when its local name does not impersonate
      // another class declared by the imported module. `Other as Calculator`
      // otherwise makes constructor syntax look like the real Calculator class.
      if (classLocal !== binding.imported && symbolKind(binding.targetRel, classLocal) === "class") return null;
      return resolvePythonClassExport(testRel, binding.targetRel, binding.imported);
    };
    /** Resolve a structural class reference such as `Imported`, `mod.Imported`. */
    const resolvePythonClassReference = (
      fromRel: string,
      structure: TreeSitterStructure,
      classRef: string
    ): { targetRel: string; className: string } | null => {
      const parts = classRef.split(".");
      if (parts.length === 1) return resolvePythonClassTarget(fromRel, structure, classRef);
      if (parts.length !== 2) return null;
      const binding = pythonProofImportBinding(fromRel, structure, parts[0]!);
      if (!binding || binding.kind !== "module" || !binding.targetRel) return null;
      return resolvePythonClassExport(fromRel, binding.targetRel, parts[1]!);
    };
    /** Exact in-repo base class resolution for a production class declaration. */
    const resolvePythonBaseClass = (fromRel: string, baseRef: string): { targetRel: string; className: string } | null => {
      const source = nonTsStructureByFile.get(fromRel)?.structure;
      if (!source) return null;
      if (!baseRef.includes(".") && symbolKind(fromRel, baseRef) === "class") return { targetRel: fromRel, className: baseRef };
      return resolvePythonClassReference(fromRel, source, baseRef);
    };
    const pythonClassInfo = (targetRel: string, className: string) =>
      nonTsStructureByFile.get(targetRel)?.structure.pythonClasses?.find((info) => info.name === className);
    /**
     * Resolve an instance or class/static method through only explicitly declared
     * in-repo base classes. A declaration on the concrete class wins MRO lookup;
     * when no declaration exists there, multiple base hits are ambiguity, not a
     * reason to pick one.
     */
    const resolvePythonMroMethod = (
      targetRel: string,
      className: string,
      methodName: string,
      classStaticOnly: boolean,
      visited = new Set<string>()
    ): string | null => {
      const key = `${targetRel}#${className}`;
      if (visited.has(key)) return null;
      visited.add(key);
      const own = pythonQualifiedMemberId(targetRel, className, methodName);
      const info = pythonClassInfo(targetRel, className);
      if (own) {
        return !classStaticOnly || info?.classStaticMethods.includes(methodName) ? own : null;
      }
      if (!info || info.bases.length === 0) return null;
      const baseHits = info.bases
        .map((base) => resolvePythonBaseClass(targetRel, base))
        .filter((base): base is { targetRel: string; className: string } => Boolean(base))
        .map((base) => resolvePythonMroMethod(base.targetRel, base.className, methodName, classStaticOnly, new Set(visited)))
        .filter((id): id is string => Boolean(id));
      return [...new Set(baseHits)].length === 1 ? baseHits[0]! : null;
    };
    const PYTHON_UNIQUE_METHOD_STOPLIST = new Set(["get", "set", "run", "call", "update", "close", "start", "stop", "process", "handle", "execute"]);
    const uniqueEligiblePythonMethod = (methodName: string): { symId: string; targetRel: string; owner: string } | null => {
      if (PYTHON_UNIQUE_METHOD_STOPLIST.has(methodName) || /^__.*__$/.test(methodName)) return null;
      const matches: Array<{ symId: string; targetRel: string; owner: string; eligible: boolean }> = [];
      for (const node of nodes) {
        if (node.kind !== "CodeSymbol" || node.properties.symbol_kind !== "method" || typeof node.properties.file !== "string") continue;
        const targetRel = node.properties.file;
        if (!targetRel.endsWith(".py") || isNonProductFile(targetRel) || node.title?.split(".").pop() !== methodName) continue;
        const name = node.title ?? "";
        const owner = typeof node.properties.member_of === "string" ? node.properties.member_of : null;
        // Uniqueness is global to in-repo production class methods; denominator
        // eligibility decides whether the sole candidate may become a proof edge,
        // never whether a conflicting owner is ignored.
        if (owner) matches.push({ symId: node.external_id, targetRel, owner, eligible: Boolean(eligiblePythonSymbol(targetRel, name)) });
      }
      const match = matches.length === 1 ? matches[0]! : null;
      return match?.eligible ? match : null;
    };
    const importsUniquePythonMethodOwner = (
      testRel: string,
      structure: TreeSitterStructure,
      candidate: { targetRel: string; owner: string }
    ): boolean => structure.imports.some((binding) => {
      const targetRel = resolvePythonImport(testRel, binding.module);
      if (targetRel !== candidate.targetRel) return false;
      return binding.kind === "module" || (binding.kind === "named" && binding.imported === candidate.owner);
    });
    const resolvePythonProofTarget = (
      testRel: string,
      structure: TreeSitterStructure,
      qualifier: string | undefined,
      callee: string,
      shadowed: Set<string>,
      instanceClass?: string,
      associationRule?: NonNullable<TreeSitterStructure["pythonProofCalls"]>[number]["associationRule"]
    ): string | null => {
      // The test replaced this very attribute before calling it: the replacement runs, not the code.
      if (qualifier && shadowed.has(`${qualifier}.${callee}`)) return null;
      const conv = conventionSibling(testRel, "python", codeFileSet);
      const conventionTargetRel = conv?.relPath && !isNonProductFile(conv.relPath) ? conv.relPath : null;
      const hasWildcardImport = structure.imports.some((i) => i.imported === "*");
      if (instanceClass) {
        if (!qualifier || shadowed.has(instanceClass) || hasWildcardImport) return null;
        const resolved = resolvePythonClassReference(testRel, structure, instanceClass);
        if (!resolved) return null; // constructor/class origin must be exact; uniqueness alone never suffices.
        const classStaticOnly = associationRule === "class_static_method";
        const owned = resolvePythonMroMethod(resolved.targetRel, resolved.className, callee, classStaticOnly);
        if (owned) return owned;
        // `Class.method()` has a distinct, strict contract: if the exact class/MRO
        // declares that method but not as @classmethod/@staticmethod, uniqueness
        // elsewhere must not silently turn an invalid instance call into coverage.
        if (classStaticOnly && resolvePythonMroMethod(resolved.targetRel, resolved.className, callee, false)) return null;
        // An exact receiver origin owns this attempt. Missing methods, an MRO
        // miss, or a class/static eligibility failure must never fall through to
        // a same-named method on another class.
        return null;
      }
      if (associationRule === "unique_method_name_import") {
        // The extractor admits only one lower-case local receiver here; local
        // assignment necessarily appears in `shadowed`, so do not apply the
        // free-call shadow guard to the qualifier itself.
        if (!qualifier || !/^[a-z_][A-Za-z0-9_]*$/.test(qualifier) || shadowed.has(callee) || hasWildcardImport) return null;
        const candidate = uniqueEligiblePythonMethod(callee);
        return candidate && importsUniquePythonMethodOwner(testRel, structure, candidate) ? candidate.symId : null;
      }
      if (!qualifier) {
        if (shadowed.has(callee)) return null;
        const binding = pythonProofImportBinding(testRel, structure, callee);
        if (binding === null) return null;
        if (binding) {
          if (binding.kind !== "named" || !binding.targetRel || isNonProductFile(binding.targetRel) || binding.imported !== callee) return null;
          // R12.3/R12.4 resolution serves the labelled association lanes only; the
          // direct-assert lane keeps its 0.2.48 resolution (and precision) unchanged.
          return associationRule ? pythonSymbolOrReExport(binding.targetRel, callee) : eligiblePythonSymbol(binding.targetRel, callee);
        }
        if (!conventionTargetRel) return null;
        if (hasWildcardImport) return null;
        return eligiblePythonSymbol(conventionTargetRel, callee);
      }
      const rootQualifier = pythonQualifierRoot(qualifier);
      if (shadowed.has(rootQualifier)) return null;
      const moduleFile = associationRule ? pythonQualifiedModuleFile(testRel, structure, qualifier) : undefined;
      if (moduleFile === null) return null;
      if (moduleFile) return isNonProductFile(moduleFile) ? null : pythonSymbolOrReExport(moduleFile, callee);
      const binding = pythonProofImportBinding(testRel, structure, rootQualifier);
      if (binding === null) return null;
      if (binding?.kind === "module") {
        return binding.targetRel && !isNonProductFile(binding.targetRel) ? eligiblePythonSymbol(binding.targetRel, callee) : null;
      }
      const classTargetRel = binding?.kind === "named" ? binding.targetRel : conventionTargetRel;
      if (binding?.kind === "named" && (!classTargetRel || isNonProductFile(classTargetRel) || binding.imported !== rootQualifier)) return null;
      if (!classTargetRel || symbolKind(classTargetRel, rootQualifier) !== "class") return null;
      return eligiblePythonSymbol(classTargetRel, `${rootQualifier}.${callee}`);
    };

    for (const [rel, { language, structure }] of nonTsStructureByFile) {
      for (const i of structure.imports) {
        let targetRel: string | null = null;
        let targetDir: string | null = null;
        if (language === "java") targetRel = javaClassByFqn.get(i.module) ?? null;
        else if (language === "python") targetRel = resolvePythonImport(rel, i.module);
        else if (language === "go") {
          targetDir = resolveGoImportDir(rel, i.module);
          const filesInPackage = targetDir ? (goFilesByDir.get(targetDir) ?? []).filter((f) => !isNonProductFile(f)) : [];
          targetRel = filesInPackage.length === 1 ? filesInPackage[0] : null;
        } else if (language === "ruby") targetRel = i.module.startsWith("./") ? resolveRelativeModule(rel, i.module, [".rb"]) : null;
        else if (language === "kotlin") targetRel = uniqueMapTarget(kotlinSymbolByFqn, i.module);
        else if (language === "rust") targetRel = resolveRustImport(rel, i.module);
        else if (language === "php") targetRel = phpClassByFqn.get(i.module) ?? null;
        else if (language === "csharp") {
          addMulti(csharpUsingNamespacesByFile, rel, i.module);
          targetRel = uniqueMapTarget(csharpFilesByNamespace, i.module);
        }
        else if (language === "c" || language === "cpp") targetRel = resolveRelativeModule(rel, i.module, [".h", ".hpp", ".hh", ".hxx", ".c", ".cc", ".cpp", ".cxx"]);
        if (!targetRel && !targetDir) {
          // Python external runtime imports do not produce graph edges, but the
          // binding still anchors `Model.delete()`/`client.replace()` as an
          // imported external call. TYPE_CHECKING imports were removed by the
          // AST extractor, so they cannot become sink provenance here.
          if (language === "python") {
            addImportBinding(rel, i.local, {}, i.imported, i.kind, i.module);
          }
          continue;
        }
        if (targetRel) {
          emitImport(rel, targetRel);
          if (language === "python" && i.kind === "named" && i.imported && i.imported !== "*" && symbolKind(targetRel, i.imported) !== undefined) {
            const importEdge = nonTsImportFacts.get(`${rel}|${targetRel}`);
            const targetId = `sym:${targetRel}#${i.imported}`;
            const named = (importEdge?.properties?.symbol_imports ?? []) as string[];
            if (importEdge && !named.includes(targetId)) importEdge.properties = { ...importEdge.properties, symbol_imports: [...named, targetId] };
          }
        }
        addImportBinding(rel, i.local, { ...(targetRel ? { targetRel } : {}), ...(targetDir ? { targetDir } : {}) }, i.imported, i.kind, i.module);
      }
    }
    // Attribute references are structural facts only when the parser identified a
    // direct module binding, that binding resolves uniquely, and its name was not
    // shadowed. Calls are already represented by CALLS and must not count twice.
    for (const [rel, { language, structure }] of nonTsStructureByFile) {
      if (language !== "python") continue;
      for (const ref of structure.pythonModuleAttributes ?? []) {
        const binding = importBindingsByFile.get(rel)?.get(ref.local);
        if (binding?.kind !== "module" || !binding.targetRel || isNonProductFile(binding.targetRel)) continue;
        const targetId = `sym:${binding.targetRel}#${ref.attribute}`;
        if (!codeSymbolIds.has(targetId)) continue;
        const importEdge = nonTsImportFacts.get(`${rel}|${binding.targetRel}`);
        if (!importEdge) continue;
        const refs = { ...(importEdge.properties?.symbol_references as Record<string, number> | undefined) };
        refs[targetId] = (refs[targetId] ?? 0) + 1;
        importEdge.properties = { ...importEdge.properties, symbol_references: refs };
      }
    }
    // Ranking facts stay graph-only. Declaration/initializer shapes were proved by
    // tree-sitter; thin delegates are admitted here only when their exact import
    // binding has no in-repo target. The scorer never reads source to reconstruct it.
    for (const [rel, { language, structure }] of nonTsStructureByFile) {
      if (language !== "python") continue;
      for (const delegate of structure.pythonThinDelegates ?? []) {
        const binding = importBindingsByFile.get(rel)?.get(delegate.importLocal);
        const node = nodeByExternalId.get(`sym:${rel}#${delegate.symbol}`);
        if (!node || !binding || binding.targetRel || binding.targetDir || pythonModulePresentInRepo(binding.module ?? "")) continue;
        node.properties.ranking_exclusion_code = "thin_external_delegate";
        node.properties.ranking_exclusion_reason_code = "python_thin_external_delegate";
        node.properties.ranking_exclusion_reason = "Thin external delegate with one bare-parameter return call — retained in the graph but excluded from priority ranking.";
      }
      for (const call of structure.pythonConstructorChainCalls ?? []) {
        if (!isPythonConstructorTerminal(call.callee.split(".").pop() ?? "", call.callee)) continue;
        const constructorSymbol = resolvePythonConstructorBinding(rel, call.constructorLocal);
        const node = nodeByExternalId.get(`sym:${rel}#${call.caller}`);
        if (!node || !constructorSymbol) continue;
        recordExternalCallee(node.external_id, call.callee);
        const current = Array.isArray(node.properties.constructor_chain_sinks)
          ? node.properties.constructor_chain_sinks.filter((value): value is { callee: string; constructor_symbol: string } =>
              Boolean(value && typeof value === "object" && typeof (value as { callee?: unknown }).callee === "string" && typeof (value as { constructor_symbol?: unknown }).constructor_symbol === "string"))
          : [];
        if (!current.some((value) => value.callee === call.callee && value.constructor_symbol === constructorSymbol) && current.length < 8) {
          node.properties.constructor_chain_sinks = [...current, { callee: call.callee, constructor_symbol: constructorSymbol }];
        }
      }
    }
    // Go package-level method index (dir → "Recv.M" → file) for receiver calls that
    // land in a sibling file of the same package.
    const goPkgMethods = new Map<string, Map<string, string>>();
    for (const [f, syms] of symbolsByFile) {
      if (!f.endsWith(".go") || f.endsWith("_test.go")) continue;
      const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
      let m = goPkgMethods.get(dir);
      if (!m) { m = new Map(); goPkgMethods.set(dir, m); }
      for (const sname of syms) if (sname.includes(".")) m.set(sname, f);
    }
    const goPackageMethodFile = (rel: string, member: string): string | undefined => {
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      return goPkgMethods.get(dir)?.get(member);
    };
    // ---- E2R (items 70, 71): two exact Python receivers the production linker did not follow.
    // `from pkg import mod` where `pkg.mod` is a repository file (not a name defined in `pkg`): a module binding.
    const pythonNamedModuleFile = (rel: string, b: NonTsImportBinding | undefined): string | null => {
      if (b?.kind !== "named" || !b.imported || b.imported === "*" || !b.module) return null;
      if (b.targetRel && symbolKind(b.targetRel, b.imported) !== undefined) return null;
      const joined = b.module.endsWith(".") ? `${b.module}${b.imported}` : `${b.module}.${b.imported}`;
      const file = resolvePythonImport(rel, joined);
      return file && file !== b.targetRel && !isNonProductFile(file) ? file : null;
    };
    // The repository class a name stands for in one file: a class defined there, an imported class (one
    // re-export hop), `mod.Class` through a module binding, or a module-level `X = Annotated[T, ...]` alias.
    const pythonClassForName = (rel: string, name: string, depth = 0): { targetRel: string; className: string } | null => {
      if (depth > 3 || isNonProductFile(rel)) return null;
      const structure = nonTsStructureByFile.get(rel)?.structure;
      const bindings = importBindingsByFile.get(rel);
      const dotted = name.split(".");
      if (dotted.length === 2) {
        const b = bindings?.get(dotted[0]!);
        const moduleFile = b?.kind === "module" ? b.targetRel ?? null : pythonNamedModuleFile(rel, b);
        return moduleFile ? pythonClassForName(moduleFile, dotted[1]!, depth + 1) : null;
      }
      if (dotted.length !== 1) return null;
      const alias = structure?.pythonAnnotatedAliases?.[name];
      if (alias) return pythonClassForName(rel, alias, depth + 1);
      if (symbolKind(rel, name) === "class") return { targetRel: rel, className: name };
      const b = bindings?.get(name);
      if (b?.kind !== "named" || !b.imported || !b.targetRel || isNonProductFile(b.targetRel)) return null;
      if (symbolKind(b.targetRel, b.imported) === "class" || symbolKind(b.targetRel, b.imported) === undefined) {
        const exported = resolvePythonClassExport(rel, b.targetRel, b.imported);
        if (exported) return exported;
      }
      const targetAlias = nonTsStructureByFile.get(b.targetRel)?.structure.pythonAnnotatedAliases?.[b.imported];
      return targetAlias ? pythonClassForName(b.targetRel, targetAlias, depth + 1) : null;
    };
    // The method a call `p.m()` on a `C`-typed parameter names: C's own, else the one repository base that
    // defines it (single-base walk, five levels). An abstract or empty method stands for an override: no edge.
    const pythonMethodOnClass = (targetRel: string, className: string, method: string, depth = 0): string | null => {
      if (depth > 5) return null;
      const info = nonTsStructureByFile.get(targetRel)?.structure.pythonClasses?.find((c) => c.name === className);
      const own = pythonQualifiedMemberId(targetRel, className, method);
      if (own) return info?.abstractMethods?.includes(method) ? null : own;
      const bases = (info?.bases ?? [])
        .map((base) => pythonClassForName(targetRel, base))
        .filter((base): base is { targetRel: string; className: string } => Boolean(base));
      if (bases.length !== 1) return null;
      return pythonMethodOnClass(bases[0]!.targetRel, bases[0]!.className, method, depth + 1);
    };

    for (const [rel, { language, structure }] of nonTsStructureByFile) {
      const localSyms = symbolsByFile.get(rel);
      if (!localSyms) continue;
      const imports = importBindingsByFile.get(rel);
      const sameFileKotlinTopLevelFunctions =
        language === "kotlin"
          ? new Set(
              (structure.topLevelSymbols ?? []).filter(
                (name) => nodeByExternalId.get(`sym:${rel}#${name}`)?.properties.symbol_kind === "function"
              )
            )
          : undefined;
      for (const c of structure.calls) {
        if (!localSyms.has(c.caller)) continue;
        const callerId = `sym:${rel}#${c.caller}`;
        const shadowed = new Set(c.shadowed);
        if (c.via === "free") {
          if (shadowed.has(c.callee)) continue;
          if (sameFileKotlinTopLevelFunctions?.has(c.callee)) {
            emitCall(callerId, `sym:${rel}#${c.callee}`, rel);
            continue;
          }
          if (language === "python" && localSyms.has(c.callee)) {
            emitCall(callerId, `sym:${rel}#${c.callee}`, rel);
            continue;
          }
          const b = imports?.get(c.callee);
          if (language === "php" && b?.targetRel && b.imported && symbolKind(b.targetRel, b.imported) !== "function") continue;
          if (b?.kind === "named" && b.imported && b.targetRel && symbolsByFile.get(b.targetRel)?.has(b.imported)) {
            emitCall(callerId, `sym:${b.targetRel}#${b.imported}`, rel);
          }
        } else if (c.qualifier) {
          const rootQualifier = language === "python" ? pythonQualifierRoot(c.qualifier) : c.qualifier.split(".")[0];
          if (language === "python" && shadowed.has(`${c.qualifier}.${c.callee}`)) continue; // a replaced attribute runs the replacement
          if (language === "python" && c.receiverAnnotation && c.qualifier === rootQualifier && rootQualifier !== "self" && rootQualifier !== "cls") {
            // A call on the caller's own annotated parameter (item 70): the declared class's method. When the
            // annotation names no repository class, the call is handled as before (a shadowed local: no edge).
            const declared = pythonClassForName(rel, c.receiverAnnotation);
            if (declared) {
              const target = pythonMethodOnClass(declared.targetRel, declared.className, c.callee);
              if (target) emitCall(callerId, target, rel);
              else recordExternalCallee(callerId, `${c.qualifier}.${c.callee}`);
              continue;
            }
          }
          if (shadowed.has(rootQualifier) && !(language === "python" && (rootQualifier === "self" || rootQualifier === "cls"))) continue;
          const b = imports?.get(rootQualifier);
          if (language === "python") {
            const callerNode = nodeByExternalId.get(callerId);
            const callerOwner = typeof callerNode?.properties.member_of === "string" ? callerNode.properties.member_of : undefined;
            const selfMember = (rootQualifier === "self" || rootQualifier === "cls") && callerOwner
              ? pythonQualifiedMemberId(rel, callerOwner, c.callee)
              : null;
            const localClassMember = pythonQualifiedMemberId(rel, rootQualifier.replace(/\(.*$/, ""), c.callee);
            const importedClassMember = b?.kind === "named" && b.imported
              ? pythonQualifiedMemberId(b.targetRel, b.imported, c.callee)
              : null;
            if (selfMember || localClassMember || importedClassMember) {
              emitCall(callerId, selfMember ?? localClassMember ?? importedClassMember!, rel);
            } else if (b?.kind === "module" && b.targetRel && symbolsByFile.get(b.targetRel)?.has(c.callee)) {
              emitCall(callerId, `sym:${b.targetRel}#${c.callee}`, rel);
            } else if (c.qualifier === rootQualifier && pythonNamedModuleFile(rel, b) && symbolsByFile.get(pythonNamedModuleFile(rel, b)!)?.has(c.callee)) {
              // `from pkg import mod`, then `mod.f()` (item 71): the same rule as `import pkg.mod as mod`.
              emitCall(callerId, `sym:${pythonNamedModuleFile(rel, b)}#${c.callee}`, rel);
            } else if (b && !b.targetRel && shouldRetainPythonImportedSink(b, c.callee)) {
              const qualifier = b.kind === "named" ? c.qualifier.replace(/\([^)]*\)/g, "") : c.qualifier;
              recordImportedStaticCallee(callerId, `${qualifier}.${c.callee}`);
            } else if (!b && !c.qualifier.includes("(") && c.qualifier.includes(".") && shouldRetainPythonReceiverFieldSink(c.qualifier, c.callee)) {
              // Attribute-chain receiver (`self.repo.delete`, `store.client.replace`):
              // retain a name fact only. Scoring applies its own persistence + verb
              // policy; no graph edge or evidence claim is created here.
              recordExternalCallee(callerId, `${c.qualifier}.${c.callee}`);
            }
          } else if (language === "go" && c.receiverVar && c.receiverType && c.qualifier === c.receiverVar) {
            // Go receiver-method call: inside `func (t *task) Run()`, `t.validate()` calls
            // `task.validate`. The receiver's type is DECLARED in the method signature, so
            // this is exact resolution: same file first, then the same package (methods of
            // one type may span files; Go forbids duplicate method names on a type, so a
            // package-level hit is unambiguous).
            const member = `${c.receiverType}.${c.callee}`;
            if (localSyms.has(member)) emitCall(callerId, `sym:${rel}#${member}`, rel);
            else {
              const pkgRel = goPackageMethodFile(rel, member);
              if (pkgRel) emitCall(callerId, `sym:${pkgRel}#${member}`, rel);
            }
          } else if (language === "go" && !b && c.receiverVar && rootQualifier === c.receiverVar) {
            // `t.client.Delete(...)`: a call through a receiver FIELD to an external or
            // interface method — no resolvable node. Retain the callee NAME on the caller
            // (Fix B) so scoring can see sinks like `DeleteWorkflowExecution`. Names only.
            recordExternalCallee(callerId, `${c.qualifier}.${c.callee}`);
          } else if (language === "go" && b?.kind === "module" && b.targetDir) {
            const targetRel = uniqueGoPackageSymbol(b.targetDir, c.callee);
            if (targetRel) emitCall(callerId, `sym:${targetRel}#${c.callee}`, rel);
          } else if (language === "rust") {
            const targetRel = uniqueRustModuleTarget(rel, c.qualifier) ?? (b?.kind === "module" ? b.targetRel : undefined);
            if (targetRel && symbolsByFile.get(targetRel)?.has(c.callee)) emitCall(callerId, `sym:${targetRel}#${c.callee}`, rel);
          } else if (language === "php" && b?.kind === "named") {
            const targetRel = guardedMemberTarget(b.targetRel, rootQualifier, c.callee);
            if (targetRel) emitCall(callerId, `sym:${targetRel}#${c.callee}`, rel);
          } else if (language === "csharp") {
            const targetRel = guardedCsharpMemberTarget(rel, rootQualifier, c.callee);
            if (targetRel) emitCall(callerId, `sym:${targetRel}#${c.callee}`, rel);
          } else if (b?.kind === "module" && b.targetRel && symbolsByFile.get(b.targetRel)?.has(c.callee)) {
            emitCall(callerId, `sym:${b.targetRel}#${c.callee}`, rel);
          } else if (language === "java" && b?.kind === "named" && b.targetRel && symbolsByFile.get(b.targetRel)?.has(c.callee)) {
            emitCall(callerId, `sym:${b.targetRel}#${c.callee}`, rel);
          }
        }
      }
    }

    const resolvePythonReferenceId = (fromRel: string, reference: string): string | null => {
      const parts = reference.split(".").filter(Boolean);
      if (parts.length === 0) return null;
      const local = parts[0];
      if (parts.length === 1 && symbolsByFile.get(fromRel)?.has(local)) return `sym:${fromRel}#${local}`;
      const localMember = parts.length > 1 ? parts.join(".") : "";
      if (localMember && symbolsByFile.get(fromRel)?.has(localMember)) return `sym:${fromRel}#${localMember}`;
      const binding = importBindingsByFile.get(fromRel)?.get(local);
      if (!binding?.targetRel || isNonProductFile(binding.targetRel)) return null;
      const targetName = binding.kind === "module"
        ? parts.slice(1).join(".")
        : [binding.imported, ...parts.slice(1)].filter(Boolean).join(".");
      return targetName && symbolsByFile.get(binding.targetRel)?.has(targetName)
        ? `sym:${binding.targetRel}#${targetName}`
        : null;
    };
    const resolvePythonMockTargetId = (testRel: string, structure: TreeSitterStructure, reference: string): string | null => {
      const parts = reference.split(".").filter(Boolean);
      if (parts.length < 2) return null;
      // `patch.object(ImportedClass, "method")` / `ImportedClass.method = MagicMock()`.
      // R11.4: identical repeated imports are one binding (same rule as proof targets).
      const binding = [...new Map(structure.imports.filter((entry) => entry.local === parts[0])
        .map((entry) => [`${entry.kind}|${entry.module}|${entry.imported ?? ""}`, entry])).values()];
      if (binding.length === 1) {
        const imported = binding[0]!;
        const targetRel = resolvePythonImport(testRel, imported.module);
        const targetName = imported.kind === "module"
          ? parts.slice(1).join(".")
          : [imported.imported, ...parts.slice(1)].filter(Boolean).join(".");
        if (targetRel && !isNonProductFile(targetRel) && symbolsByFile.get(targetRel)?.has(targetName)) {
          return `sym:${targetRel}#${targetName}`;
        }
      }
      // `patch("package.module.Class.method")`: find one exact in-repo module
      // prefix, then require the remaining class-method symbol to exist there.
      // R11.3: the last split (`patch("package.module.function")`) resolves a
      // module-level function, so a patched free function is suppressed like a
      // patched method instead of being silently ignored.
      for (let i = 1; i < parts.length; i++) {
        const targetRel = uniquePythonModule(parts.slice(0, i).join("."));
        const targetName = parts.slice(i).join(".");
        if (targetRel && !isNonProductFile(targetRel) && symbolsByFile.get(targetRel)?.has(targetName)) {
          return `sym:${targetRel}#${targetName}`;
        }
        // R12.4: a patch on a re-exported path suppresses the terminal function too.
        if (targetRel && !targetName.includes(".") && !symbolsByFile.get(targetRel)?.has(targetName)) {
          const terminal = pythonReExportTerminal(targetRel, targetName);
          if (terminal && symbolsByFile.get(terminal)?.has(targetName)) return `sym:${terminal}#${targetName}`;
        }
      }
      return null;
    };
    const mockedPythonTargetIds = (testRel: string, structure: TreeSitterStructure): Set<string> => new Set(
      (structure.pythonMockedMethods ?? [])
        .map((reference) => resolvePythonMockTargetId(testRel, structure, reference))
        .filter((id): id is string => Boolean(id))
    );
    const seenPythonDependencyEdges = new Set<string>();
    for (const [rel, { language, structure }] of nonTsStructureByFile) {
      if (language !== "python") continue;
      for (const dependency of structure.pythonDependencies ?? []) {
        const handlerId = `sym:${rel}#${dependency.handler}`;
        const dependencyId = resolvePythonReferenceId(rel, dependency.dependency);
        if (!codeSymbolIds.has(handlerId) || !dependencyId || !codeSymbolIds.has(dependencyId)) continue;
        const callKey = `${handlerId}|${dependencyId}`;
        if (!seenCalls.has(callKey)) {
          seenCalls.add(callKey);
          edges.push(
            makeEdge({
              from_external_id: handlerId,
              to_external_id: dependencyId,
              relationship_type: "CALLS",
              evidence_strength: "framework-derived",
              review_status: "auto_detected",
              provenance: prov(rel),
              properties: { call_via: "fastapi_dependency", resolution: "tree_sitter_exact" }
            })
          );
        }
        for (const contract of behaviorContractsByFile.get(rel) ?? []) {
          if (contract.framework !== "fastapi" || contract.handler !== dependency.handler) continue;
          const key = `${contract.id}|${dependencyId}`;
          if (seenPythonDependencyEdges.has(key)) continue;
          seenPythonDependencyEdges.add(key);
          pythonDependencyEdges++;
          edges.push(
            makeEdge({
              from_external_id: contract.id,
              to_external_id: dependencyId,
              relationship_type: "DEPENDS_ON",
              evidence_strength: "framework-derived",
              review_status: "auto_detected",
              provenance: prov(rel),
              properties: { framework: "fastapi", dependency: dependency.dependency }
            })
          );
        }
      }
    }

    // Python's first-pass denominator is intentionally conservative. Promote only
    // concrete production methods/functions reached from a framework handler by
    // exact hard/framework CALLS edges. This repairs denominator visibility without
    // admitting every class or utility into the score population.
    const pythonNodeIds = new Set(
      nodes
        .filter((n) => n.kind === "CodeSymbol" && typeof n.properties.file === "string" && n.properties.file.endsWith(".py"))
        .map((n) => n.external_id)
    );
    const pythonAdjacency = new Map<string, Array<{ target: string; edgeKind: string }>>();
    for (const edge of edges) {
      if (edge.relationship_type !== "CALLS" || !pythonNodeIds.has(edge.from_external_id) || !pythonNodeIds.has(edge.to_external_id)) continue;
      const list = pythonAdjacency.get(edge.from_external_id);
      const step = { target: edge.to_external_id, edgeKind: edge.relationship_type };
      if (list) list.push(step);
      else pythonAdjacency.set(edge.from_external_id, [step]);
    }
    const pythonEntrypoints = [...new Set(edges
      .filter((e) => e.relationship_type === "IMPLEMENTED_IN" && pythonNodeIds.has(e.to_external_id))
      .map((e) => e.to_external_id))].sort();
    const reachablePython = new Set<string>(pythonEntrypoints);
    const pythonWitness = new Map<string, { seed: string; edgeKinds: string[]; hopCount: number }>(
      pythonEntrypoints.map((seed) => [seed, { seed, edgeKinds: [], hopCount: 0 }])
    );
    let frontier = [...pythonEntrypoints];
    for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const current of frontier) {
        const currentWitness = pythonWitness.get(current);
        if (!currentWitness) continue;
        for (const step of pythonAdjacency.get(current) ?? []) {
          if (reachablePython.has(step.target)) continue;
          reachablePython.add(step.target);
          pythonWitness.set(step.target, {
            seed: currentWitness.seed,
            edgeKinds: [...currentWitness.edgeKinds, step.edgeKind],
            hopCount: currentWitness.hopCount + 1
          });
          next.push(step.target);
        }
      }
      frontier = next;
    }
    for (const id of reachablePython) {
      const node = nodeByExternalId.get(id);
      if (!node || node.properties.symbol_kind === "class") continue;
      const witness = pythonWitness.get(id);
      node.properties.endpoint_reachable = true;
      if (witness) {
        node.properties.denominator_witness = {
          seed: witness.seed,
          edge_kinds: witness.edgeKinds,
          hop_count: witness.hopCount
        };
      }
      if (node.denominator_eligible === true) continue;
      const callableName = (node.title ?? "").split(".").pop() ?? node.title ?? "";
      if (callableName.startsWith("_") || node.properties.denominator_reason_code !== "not_entry_point_adjacent") continue;
      // A method that only hands its own arguments to `self.<attr>.<m>` is plumbing: route reach does not make it count.
      const passThroughRel = id.slice(4).split("#")[0]!;
      const passThroughName = id.split("#")[1] ?? "";
      if (nonTsStructureByFile.get(passThroughRel)?.structure.pythonSelfPassThroughs?.includes(passThroughName)) {
        node.properties.denominator_reason_code = "pass_through";
        node.denominator_reason = "Only hands its own arguments to one other method (self.<attr>.<method>) — reached from a route, kept in the graph, not counted.";
        continue;
      }
      node.denominator_eligible = true;
      node.denominator_reason = "Transitively reachable from a Python framework entrypoint through exact static calls.";
      node.properties.denominator_promotion = "python_entrypoint_reachable";
      pythonEndpointReachablePromoted++;
    }
    const pythonOwnersWithMethods = new Set(
      nodes
        .filter(
          (n) =>
            n.kind === "CodeSymbol" &&
            n.properties.symbol_kind === "method" &&
            typeof n.properties.file === "string" &&
            n.properties.file.endsWith(".py") &&
            typeof n.properties.member_of === "string"
        )
        .map((n) => `${n.properties.file}#${n.properties.member_of}`)
    );
    for (const node of nodes) {
      if (
        node.kind === "CodeSymbol" &&
        node.properties.symbol_kind === "class" &&
        typeof node.properties.file === "string" &&
        pythonOwnersWithMethods.has(`${node.properties.file}#${node.title ?? ""}`)
      ) {
        node.properties.ranking_exclusion_code = "python_class_with_methods";
        node.properties.ranking_exclusion_reason = "Python class has mapped method symbols — retained in graph and denominator, but methods own its priority ranking.";
        pythonStructuralContainersExcluded++;
      }
    }
    const seenGoProof = new Set<string>();
    const proofVerifiedAt = scanStartMs;
    for (const [testRel, structure] of goTestStructureByFile) {
      const testExternalId = `test:${testRel}`;
      for (const proof of structure.goProofCalls ?? []) {
        goProofAttempted++;
        const symId = resolveGoProofTarget(testRel, structure, proof.qualifier, proof.callee, new Set(proof.shadowed), proof.receiverLocal, proof.receiverCtor);
        if (!symId) continue;
        const edgeKey = `${testExternalId}|${symId}`;
        if (seenGoProof.has(edgeKey)) continue;
        seenGoProof.add(edgeKey);
        goProofConfirmedPairs++;
        // `test_name` = the enclosing `func TestXxx` (or its literal-named subtest path,
        // `TestXxx/sub`) where the assertion witnessed the target. STRUCTURAL METADATA ONLY
        // (never proof) — it lets Go auto-drive pick the exact `go test -run` for THIS target
        // even when the file has many tests, where the file-level `test_names[]` cannot
        // disambiguate. Only `[A-Za-z0-9_]` path segments are accepted (defensive; the
        // extractor already drops runtime/unsafe subtest names to the bare parent).
        // `assertion_line` (Slice 2) = the 1-based test-source line of the assertion that
        // witnessed the target. STRUCTURAL METADATA ONLY — it lets the Go oracle bind a
        // runtime-named subtest's mutant failure to THIS exact assertion (a sibling subtest
        // asserting at a different line is refused). Emitted only alongside a valid test_name.
        const goEdgeProps = /^Test[A-Za-z0-9_]+(\/[A-Za-z0-9_]+)*$/.test(proof.testName)
          ? { test_name: proof.testName, ...(typeof proof.assertionLine === "number" ? { assertion_line: proof.assertionLine } : {}) }
          : undefined;
        edges.push(
          makeEdge({
            from_external_id: symId,
            to_external_id: testExternalId,
            relationship_type: "TESTED_BY",
            evidence_strength: "hard",
            review_status: "auto_detected",
            provenance: prov(testRel, hashString(`${symId}:${proof.assertion}`)),
            last_verified: proofVerifiedAt,
            ...(goEdgeProps ? { properties: goEdgeProps } : {})
          })
        );
        edges.push(
          makeEdge({
            from_external_id: testExternalId,
            to_external_id: symId,
            relationship_type: "COVERS",
            evidence_strength: "hard",
            review_status: "auto_detected",
            provenance: prov(testRel, hashString(`${symId}:${proof.assertion}`)),
            last_verified: proofVerifiedAt,
            ...(goEdgeProps ? { properties: goEdgeProps } : {})
          })
        );
      }
    }
    const seenJavaProof = new Set<string>();
    for (const [testRel, structure] of javaTestStructureByFile) {
      const testExternalId = `test:${testRel}`;
      for (const proof of structure.javaProofCalls ?? []) {
        javaProofAttempted++;
        const symId = resolveJavaProofTarget(structure, proof);
        if (!symId) continue;
        const edgeKey = `${testExternalId}|${symId}`;
        if (seenJavaProof.has(edgeKey)) continue;
        seenJavaProof.add(edgeKey);
        javaProofConfirmedPairs++;
        // `test_name` = the enclosing `@Test` method where the assertion witnessed the
        // target. STRUCTURAL METADATA ONLY (never proof) — it lets Java auto-drive pick
        // the exact `mvn test -Dtest=Class#method` for THIS target even when the test
        // class has many @Test methods, where the file-level `test_names[]` cannot
        // disambiguate. Only a plain Java identifier is recorded (defensive; the
        // extractor already yields one). Provenance hash is unchanged.
        const javaEdgeProps = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(proof.testName) ? { test_name: proof.testName } : undefined;
        edges.push(
          ...makeProofEdges({
            testRel,
            symId,
            provenance: prov(testRel, hashString(`${symId}:${proof.assertion}:${proof.className}.${proof.callee}`)),
            lastVerified: proofVerifiedAt,
            ...(javaEdgeProps ? { properties: javaEdgeProps } : {})
          })
        );
      }
    }
    const seenPythonProof = new Set<string>();
    for (const [testRel, structure] of pythonTestStructureByFile) {
      const testExternalId = `test:${testRel}`;
      for (const proof of structure.pythonProofCalls ?? []) {
        pythonProofAttempted++;
        const symId = resolvePythonProofTarget(
          testRel,
          structure,
          proof.qualifier,
          proof.callee,
          new Set(proof.shadowed),
          proof.instanceClass,
          proof.associationRule
        );
        if (!symId) continue;
        // A sibling test's mock is irrelevant. Include only this test's body and
        // decorators, its recursively used fixtures, and module autouse fixtures.
        // Opaque fixture selection fails closed; the AST traversal resolves finite,
        // locally declared parametrized fixtures and their actual mocks before this gate.
        const unknownMockScope = structure.pythonUnknownMockScopeTests?.includes(proof.testName) ?? false;
        if (unknownMockScope) continue;
        const references = structure.pythonMocksByTest?.[proof.testName] ?? structure.pythonMockedMethods ?? [];
        const scopedStructure = { ...structure, pythonMockedMethods: references };
        const mockedTargets = mockedPythonTargetIds(testRel, scopedStructure);
        const mockedReferences = new Set(references);
        const unresolvedMockedMethodNames = new Set(
          references.filter((reference) => !resolvePythonMockTargetId(testRel, structure, reference))
            .map((reference) => reference.split(".").pop())
            .filter((name): name is string => Boolean(name))
        );
        if (mockedTargets.has(symId)) continue;
        // Keep exact unresolved local receiver and unique-method-name negatives.
        const localMockReference = proof.qualifier
          ? `${pythonQualifierRoot(proof.qualifier)}.${proof.callee}`
          : null;
        if (localMockReference && mockedReferences.has(localMockReference)) continue;
        if (unresolvedMockedMethodNames.has(proof.callee) && uniqueEligiblePythonMethod(proof.callee)?.symId === symId) continue;
        const edgeKey = `${testExternalId}|${symId}`;
        if (seenPythonProof.has(edgeKey)) continue;
        seenPythonProof.add(edgeKey);
        pythonProofConfirmedPairs++;
        const pythonEdgeProps = /^(?:Test[A-Za-z0-9_]*::)?test_[A-Za-z0-9_]+$/.test(proof.testName)
          ? { test_name: proof.testName }
          : undefined;
        const pythonAssociationProps = proof.associationRule
          ? {
              static_association: {
                detector: proof.associationRule === "unique_method_name_import" ? "unique_method_name_import" : "python_static_association",
                rule: proof.associationRule,
                reason: proof.associationRule === "unique_method_name_import"
                  ? "Unresolved receiver, one unique imported in-repo method owner, one direct invocation, and one direct pytest assertion; this is Association only, never Proven."
                  : proof.associationRule === "stored_result_assert"
                    ? "Exact imported call whose stored result (written once) is checked by a later pytest assert; this is Association only, never Proven."
                    : proof.associationRule === "raises_block"
                      ? "Exact imported call that is the only statement inside pytest.raises; this is Association only, never Proven."
                      : proof.associationRule === "nested_assert_call"
                        ? "Exact imported call nested inside a pytest assert condition; this is Association only, never Proven."
                        : proof.associationRule === "raised_call_in_raises"
                          ? "Exact imported call raised as the only statement inside pytest.raises; this is Association only, never Proven."
                      : "Exact static receiver origin and direct invocation; this is Association only, never Proven."
              }
            }
          : undefined;
        edges.push(
          ...makeProofEdges({
            testRel,
            symId,
            provenance: proof.associationRule
              ? { ...prov(testRel, hashString(`${symId}:${proof.assertion}`)), detector: proof.associationRule === "unique_method_name_import" ? "unique_method_name_import" : "python_static_association" }
              : prov(testRel, hashString(`${symId}:${proof.assertion}`)),
            lastVerified: proofVerifiedAt,
            ...(pythonEdgeProps || pythonAssociationProps ? { properties: { ...pythonEdgeProps, ...pythonAssociationProps } } : {})
          })
        );
      }
    }
  }

  // Persist retained callees for every language mix. This must live outside the
  // non-TS conditional: a TypeScript-only repository still needs its unresolved
  // external and import-anchored static calls available to risk scoring.
  if (externalCalleesByCaller.size > 0 || importedStaticCalleesByCaller.size > 0) {
    const byId = new Map(nodes.map((n) => [n.external_id, n] as const));
    const callerIds = new Set([...externalCalleesByCaller.keys(), ...importedStaticCalleesByCaller.keys()]);
    for (const callerId of callerIds) {
      const n = byId.get(callerId);
      if (!n) continue;
      const external = externalCalleesByCaller.get(callerId);
      const importedStatic = importedStaticCalleesByCaller.get(callerId);
      n.properties = {
        ...(n.properties ?? {}),
        ...(external?.size ? { external_callees: [...external].sort() } : {}),
        ...(importedStatic?.size ? { imported_static_callees: [...importedStatic].sort() } : {})
      };
    }
  }

  // ---- Static assertion candidates (Phase 4 / Gate 2): TypeChecker-derived hard edges ----
  // Upgrade resolver-derived test->source candidates to HARD TESTED_BY/COVERS
  // ONLY where the 5-conjunct confirmer proves a runtime, asserted use of a real
  // exported binding. These edges are static candidate evidence for association
  // and diagnostics only; public Proven is minted solely from dynamic targeted
  // proof records in the metadata-only ledger. Stem-derived links are NEVER
  // confirmation inputs. (v1 narrow scope: a candidate whose target is a re-export
  // barrel — which holds no LOCAL behavior symbols — is not confirmed here;
  // barrel-routed confirmation is a documented follow-up. Under-confirming is the
  // desired failure mode.)
  let confirmedCoverage: { confirmed_pairs: number; associated_pairs?: number; attempted: number; capped_downgrades: number; skipped_files_limit: number } | undefined;
  if (readContent && eligibleSymbolsByFile.size > 0) {
    const absByRel = new Map(resolveFiles.map((f) => [f.rel, f.abs]));
    const candidates: ConfirmCandidate[] = [];
    const seenPair = new Set<string>();
    for (const e of candidate_edges) {
      // resolver-derived MAY_RELATE_TO only (evidence_strength "candidate"); the
      // weak stem fallback has not been emitted yet, and would be excluded anyway.
      if (e.relationship_type !== "MAY_RELATE_TO" || e.evidence_strength !== "candidate") continue;
      const testRel = e.from_external_id;
      const implRel = e.to_external_id;
      if (!eligibleSymbolsByFile.has(implRel)) continue;
      const testAbs = absByRel.get(testRel);
      const implAbs = absByRel.get(implRel);
      if (!testAbs || !implAbs) continue;
      const key = `${testRel}|${implRel}`;
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      candidates.push({ testRel, testAbs, implRel, implAbs });
    }
    // Import-derived pairing: a test file is a candidate for every in-repo
    // impl file it imports — an import IS the relationship; resolution
    // (relative, tsconfig paths, npm/pnpm workspace names) decides
    // membership. Adds PAIRS only; the assertion-aware confirmer remains
    // the sole judge.
    {
      const pairRoot = repoRootOf(root);
      const wsPkgs = workspacePackages(pairRoot);
      const relByAbs = new Map(resolveFiles.map((f) => [f.abs, f.rel]));
      const IMPORT_SPEC_RE = /(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
      // A class the test reaches without importing it is paired too: the base classes of an
      // imported class, and the classes a fixture module's `extend<T>(…)` hands its tests.
      const classPairing = new ClassPairing(
        (spec, fromAbs) => resolveSpecifier(spec, fromAbs, pairRoot, wsPkgs),
        (abs) => followReexports(abs, pairRoot, wsPkgs)
      );
      for (const tf of resolveFiles) {
        if (tf.role !== "test") continue;
        let srcTxt = "";
        try { srcTxt = readFileSync(tf.abs, "utf8"); } catch { continue; }
        let m: RegExpExecArray | null;
        IMPORT_SPEC_RE.lastIndex = 0;
        while ((m = IMPORT_SPEC_RE.exec(srcTxt)) !== null) {
          const spec = m[1] ?? m[2];
          if (!spec) continue;
          const resolvedAbs = resolveSpecifier(spec, tf.abs, pairRoot, wsPkgs);
          if (!resolvedAbs) continue;
          // A file that only re-exports another module (`module.exports = require('./lib/x')`,
          // `export * from './x'`) is followed to that module, up to three hops, so a test that imports a
          // package's entry file is paired with the file that defines what it calls.
          const reached = followReexports(resolvedAbs, pairRoot, wsPkgs);
          for (const implAbs of [...reached, ...reached.flatMap((abs) => classPairing.relatedFiles(abs))]) {
            const implRel = relByAbs.get(implAbs);
            if (!implRel || !eligibleSymbolsByFile.has(implRel)) continue;
            const key = `${tf.rel}|${implRel}`;
            if (seenPair.has(key)) continue;
            seenPair.add(key);
            candidates.push({ testRel: tf.rel, testAbs: tf.abs, implRel, implAbs });
          }
        }
      }
    }
    // No file limit unless one is asked for: a limit decides by rank which real links are never checked.
    const confirmFileLimit = Math.max(1, Number(process.env.ORANGEPRO_MAX_CONFIRM_FILES) || Number.POSITIVE_INFINITY);
    const heapFraction = Number(process.env.ORANGEPRO_CONFIRM_HEAP_FRACTION);
    const partialOf = (ran: ConfirmCandidate[], reason: ConfirmationPartial["reason"]): ConfirmationPartial | undefined => {
      const ranPairs = new Set(ran.map((c) => `${c.testRel}|${c.implRel}`));
      const all = new Set<string>();
      const unchecked = new Set<string>();
      for (const c of candidates) {
        for (const name of eligibleSymbolsByFile.get(c.implRel) ?? []) {
          const id = `sym:${c.implRel}#${name}`;
          all.add(id);
          if (!ranPairs.has(`${c.testRel}|${c.implRel}`)) unchecked.add(id);
        }
      }
      if (unchecked.size === 0) return undefined;
      return { confirmed_functions: all.size - unchecked.size, total_functions: all.size, reason };
    };
    const withPartial = (partial: ConfirmationPartial | undefined): { partial?: ConfirmationPartial } => {
      if (!partial) return {};
      warnings.push(confirmationPartialLine(partial));
      return { partial };
    };
    const riskSymbolLimit = Math.max(1, Number(process.env.ORANGEPRO_CONFIRM_RISK_SYMBOLS) || DEFAULT_CONFIRM_RISK_SYMBOLS);
    const involved = new Set<string>();
    for (const c of candidates) {
      involved.add(c.testAbs);
      involved.add(c.implAbs);
    }
    if (candidates.length === 0) {
      confirmedCoverage = { confirmed_pairs: 0, associated_pairs: 0, attempted: 0, capped_downgrades: 0, skipped_files_limit: 0 };
    } else try {
      const scoped = involved.size > confirmFileLimit
        ? selectRiskScopedConfirmCandidates({
            candidates,
            nodes,
            edges,
            candidate_edges,
            root,
            confirmFileLimit,
            riskSymbolLimit,
            eligibleSymbolsByFile
          })
        : { candidates, riskSymbols: 0, involvedFiles: involved.size };
      if (involved.size > confirmFileLimit && scoped.candidates.length === 0) {
        confirmedCoverage = { confirmed_pairs: 0, associated_pairs: 0, attempted: 0, capped_downgrades: 0, skipped_files_limit: involved.size };
        Object.assign(confirmedCoverage, withPartial(partialOf([], "file_limit")));
        warnings.push(
          `Static confirmation skipped: ${involved.size} files exceed the confirmer file limit (${confirmFileLimit}), and no high-risk subset fit. Use \`--base <ref>\` for PR-scoped confirmation, or raise ORANGEPRO_MAX_CONFIRM_FILES.`
        );
      } else {
        const isolated = runConfirmerIsolated({
          candidates: scoped.candidates,
          symbolsByImpl: eligibleSymbolsByFile,
          existingSymIds: codeSymbolIds,
          anchorFile: path.join(root, "package.json"),
          heapFraction: heapFraction > 0 && heapFraction <= 1 ? heapFraction : 0.85
        });
        const result = isolated.output;
        if (isolated.mode === "child_reduced_lookup") {
          warnings.push(`Static confirmation used the compiler's own import rules only: the full import lookup needed more than the ${isolated.heap_mb} MB this machine gives it. Some test links that need a tsconfig alias, an extensionless or folder import may be missing.`);
        } else if (isolated.mode === "skipped_memory") {
          warnings.push(`Static confirmation skipped: it needed more than the ${isolated.heap_mb} MB this machine gives it, even with the compiler's own import rules. Use \`--base <ref>\` for PR-scoped confirmation, or lower ORANGEPRO_MAX_CONFIRM_FILES.`);
        }
        const proofVerifiedAt = scanStartMs;
        const seenEdge = new Set<string>();
        let confirmedPairs = 0;
        for (const c of result.confirmations) {
          const edgeKey = `test:${c.testRel}|${c.symId}`;
          if (seenEdge.has(edgeKey)) continue;
          seenEdge.add(edgeKey);
          confirmedPairs++;
          edges.push(
            ...makeProofEdges({
              testRel: c.testRel,
              symId: c.symId,
              provenance: prov(c.testRel, hashString(c.symId)),
              lastVerified: proofVerifiedAt
            })
          );
        }
        let associatedPairs = 0;
        for (const c of result.associations) {
          const edgeKey = `test:${c.testRel}|${c.symId}`;
          if (seenEdge.has(edgeKey)) continue;
          seenEdge.add(edgeKey);
          associatedPairs++;
          edges.push(
            ...makeProofEdges({
              testRel: c.testRel,
              symId: c.symId,
              provenance: prov(c.testRel, hashString(`${c.symId}:runtime-invocation`)),
              lastVerified: proofVerifiedAt,
              properties: {
                static_association: "runtime_invocation",
                assertion_observed: false,
                association_reason: c.reason
              }
            })
          );
        }
        confirmedCoverage = {
          confirmed_pairs: confirmedPairs,
          associated_pairs: associatedPairs,
          attempted: result.attempted,
          capped_downgrades: result.capped_downgrades,
          skipped_files_limit: involved.size > confirmFileLimit ? involved.size : 0,
          ...withPartial(partialOf(scoped.candidates.slice(0, result.completed), result.stopped ? "memory" : "file_limit")),
          ...(isolated.mode !== "in_process" && isolated.mode !== "child" ? { import_lookup: isolated.mode === "child_reduced_lookup" ? "compiler_rules_only" : "skipped" } : {}),
          ...(involved.size > confirmFileLimit
            ? {
                scoped_by_risk: {
                  candidate_pairs: scoped.candidates.length,
                  involved_files: scoped.involvedFiles,
                  risk_symbols: scoped.riskSymbols,
                  risk_symbol_limit: riskSymbolLimit,
                  file_limit: confirmFileLimit
                }
              }
            : {})
        };
        if (involved.size > confirmFileLimit) {
          warnings.push(
            `Static confirmation scoped: ${involved.size} files exceed the confirmer file limit (${confirmFileLimit}); ran ${scoped.candidates.length} candidate pair(s) from the top ${scoped.riskSymbols} risk-ranked symbol(s). Public Proven still requires dynamic targeted proof.`
          );
        }
      }
    } catch (err) {
      // The confirmer is best-effort: an exotic tsconfig (composite/references)
      // or a TS compiler-API edge must NEVER crash analyze. Degrade to
      // candidate-only coverage with a disclosure.
      const msg = err instanceof Error ? err.message : String(err);
      confirmedCoverage = { confirmed_pairs: 0, associated_pairs: 0, attempted: 0, capped_downgrades: 0, skipped_files_limit: 0 };
      Object.assign(confirmedCoverage, withPartial(partialOf([], "error")));
      warnings.push(
        `Static confirmation skipped: the structural confirmer could not run on this project (${msg.slice(0, 160)}). Coverage is reported from candidate links only.`
      );
    }
  }
  // ---- Static route links (J4): a supertest request to a traced app's route links the test to what the
  // route runs: a named handler, or the counted functions an inline handler calls directly (one hop).
  // Linked evidence, never proof. Read from source files only; anything computed is counted, never guessed.
  let routeLinkCounts: RouteLinkCounts | undefined;
  if (readContent && eligibleSymbolsByFile.size > 0 && resolveFiles.some((f) => f.role === "test")) {
    try {
      const routeRoot = repoRootOf(root);
      const counted = new Set<string>();
      for (const [rel, names] of eligibleSymbolsByFile) for (const name of names) counted.add(`sym:${rel}#${name}`);
      const result = computeRouteLinks({
        files: resolveFiles,
        symbols: counted,
        repoRoot: routeRoot,
        wsPkgs: workspacePackages(routeRoot),
        read: (abs) => {
          try {
            return readFileSync(abs, "utf8");
          } catch {
            return null;
          }
        }
      });
      const hardPairs = new Set(
        edges.filter((e) => e.evidence_strength === "hard" && e.relationship_type === "TESTED_BY").map((e) => `${e.to_external_id}|${e.from_external_id}`)
      );
      let added = 0;
      for (const link of result.links) {
        const testId = `test:${link.testRel}`;
        if (hardPairs.has(`${testId}|${link.symId}`)) continue;
        hardPairs.add(`${testId}|${link.symId}`);
        added++;
        edges.push(
          ...makeProofEdges({
            testRel: link.testRel,
            symId: link.symId,
            provenance: prov(link.testRel, hashString(`${link.symId}:route:${link.method} ${link.path}`)),
            lastVerified: scanStartMs,
            properties: { route_link: { method: link.method, path: link.path, via: link.via, site: link.site } }
          })
        );
      }
      routeLinkCounts = { ...result.counts, links: added };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Route linking skipped: ${msg.slice(0, 160)}.`);
    }
  }
  // ---- Python route links (SC-02): a test that sends a request through an HTTP test client built over the
  // repository's own application links to the route's handler. The client is traced (fixtures, imports,
  // wrappers), never matched by path alone. Linked evidence, never proof.
  if (readContent && eligibleSymbolsByFile.size > 0 && pyRouteFiles.some((f) => f.role === "test")) {
    try {
      const counted = new Set<string>();
      for (const [rel, names] of eligibleSymbolsByFile) for (const name of names) counted.add(`sym:${rel}#${name}`);
      const absByRel = new Map(pyRouteFiles.map((f) => [f.rel, f.abs]));
      const result = computePythonRouteLinks({
        files: pyRouteFiles.map((f) => ({ rel: f.rel, role: f.role })),
        symbols: counted,
        read: (rel) => {
          const abs = absByRel.get(rel);
          if (!abs) return null;
          try {
            return readFileSync(abs, "utf8");
          } catch {
            return null;
          }
        }
      });
      const hardPairs = new Set(
        edges.filter((e) => e.evidence_strength === "hard" && e.relationship_type === "TESTED_BY").map((e) => `${e.to_external_id}|${e.from_external_id}`)
      );
      let added = 0;
      for (const link of result.links) {
        const testId = `test:${link.testRel}`;
        if (hardPairs.has(`${testId}|${link.symId}`)) continue;
        hardPairs.add(`${testId}|${link.symId}`);
        added++;
        edges.push(
          ...makeProofEdges({
            testRel: link.testRel,
            symId: link.symId,
            provenance: prov(link.testRel, hashString(`${link.symId}:route:${link.method} ${link.path}`)),
            lastVerified: scanStartMs,
            properties: { route_link: { method: link.method, path: link.path, via: link.via, site: link.site } }
          })
        );
      }
      if (result.counts.routes > 0 || result.counts.requests > 0) {
        const c = { ...result.counts, links: added };
        if (!routeLinkCounts) routeLinkCounts = c;
        else for (const k of Object.keys(c) as Array<keyof RouteLinkCounts>) routeLinkCounts[k] += c[k];
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Python route linking skipped: ${msg.slice(0, 160)}.`);
    }
  }
  // ---- Receiver typing (J4): calls through a re-export file and members of a value a factory built from
  // another module's exported object are Linked; calls on a handler's parameters, matched by name only, are
  // candidates (Unconfirmed), because the step to those parameters runs in code the map does not read.
  let receiverCounts: ReceiverCounts | undefined;
  if (readContent && eligibleSymbolsByFile.size > 0 && resolveFiles.some((f) => f.role === "test")) {
    try {
      const rtRoot = repoRootOf(root);
      const counted = new Set<string>();
      for (const [rel, names] of eligibleSymbolsByFile) for (const name of names) counted.add(`sym:${rel}#${name}`);
      const result = computeReceiverLinks({
        files: resolveFiles,
        symbols: counted,
        repoRoot: rtRoot,
        wsPkgs: workspacePackages(rtRoot),
        read: (abs) => {
          try {
            return readFileSync(abs, "utf8");
          } catch {
            return null;
          }
        }
      });
      const hardPairs = new Set(
        edges.filter((e) => e.evidence_strength === "hard" && e.relationship_type === "TESTED_BY").map((e) => `${e.to_external_id}|${e.from_external_id}`)
      );
      let linksAdded = 0;
      for (const link of result.links) {
        const testId = `test:${link.testRel}`;
        if (hardPairs.has(`${testId}|${link.symId}`)) continue;
        hardPairs.add(`${testId}|${link.symId}`);
        linksAdded++;
        edges.push(
          ...makeProofEdges({
            testRel: link.testRel,
            symId: link.symId,
            provenance: prov(link.testRel, hashString(`${link.symId}:receiver:${link.kind}`)),
            lastVerified: scanStartMs,
            properties:
              link.kind === "factory_member"
                ? { receiver_link: { kind: link.kind, value: link.value, factory: link.factory, owner_file: link.ownerFile } }
                : { receiver_link: { kind: link.kind } }
          })
        );
      }
      const candidatePairs = new Set(candidate_edges.filter((e) => e.relationship_type === "MAY_BE_TESTED_BY").map((e) => `${e.from_external_id}|${e.to_external_id}`));
      let candidatesAdded = 0;
      for (const c of result.candidates) {
        const testId = `test:${c.testRel}`;
        if (hardPairs.has(`${testId}|${c.symId}`) || candidatePairs.has(`${c.symId}|${testId}`)) continue;
        candidatePairs.add(`${c.symId}|${testId}`);
        candidatesAdded++;
        candidate_edges.push(
          makeCandidateEdge({
            from_external_id: c.symId,
            to_external_id: testId,
            relationship_type: "MAY_BE_TESTED_BY",
            evidence_strength: "candidate",
            reason: `${RECEIVER_CANDIDATE_REASON_PREFIX} ${c.param}: a function the test registers on ${c.value} (from ${c.factory}) calls ${c.symId.slice(c.symId.lastIndexOf("#") + 1)}. The step from ${c.value} to ${c.param} runs in code the map does not read, so the match is by name only.`,
            // Read first the test named after the function (`res.cookie` → `res.cookie.js`) when there is one.
            confidence: path.basename(c.testRel).includes(c.symId.slice(c.symId.lastIndexOf("#") + 1)) ? 0.55 : 0.5,
            provenance: prov(c.testRel, hashString(`${c.symId}:receiver:handler_name`))
          })
        );
      }
      receiverCounts = { ...result.counts, factory_member_links: result.links.filter((l) => l.kind === "factory_member").length, reexport_calls: result.links.filter((l) => l.kind === "reexport_call").length };
      receiverCounts = { ...receiverCounts, handler_name_candidates: candidatesAdded };
      void linksAdded;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Receiver typing skipped: ${msg.slice(0, 160)}.`);
    }
  }
  const nonTsHardProofAttempted = goProofAttempted + javaProofAttempted + pythonProofAttempted;
  if (nonTsHardProofAttempted > 0) {
    confirmedCoverage = {
      confirmed_pairs: (confirmedCoverage?.confirmed_pairs ?? 0) + goProofConfirmedPairs + javaProofConfirmedPairs + pythonProofConfirmedPairs,
      associated_pairs: confirmedCoverage?.associated_pairs ?? 0,
      attempted: (confirmedCoverage?.attempted ?? 0) + nonTsHardProofAttempted,
      capped_downgrades: confirmedCoverage?.capped_downgrades ?? 0,
      skipped_files_limit: confirmedCoverage?.skipped_files_limit ?? 0
    };
  }

  // Link remaining test files to a source sibling — SECONDARY, for files the
  // resolver cannot link (non-TS/JS languages, no resolvable imports). A naming/
  // path convention, so candidate/weak (never-proof); skipped entirely for any
  // test file the import graph already linked.
  //
  // (a) PER-LANGUAGE CONVENTION (Go `_test.go`, JVM `FooTest`↔`Foo` src/test→
  //     src/main mirror, Python `test_x.py`↔`x.py` tests/ mirror): predict the
  //     exact sibling path and verify it was scanned. High precision, so it wins
  //     over the coarse global stem match. (b) GLOBAL STEM fallback otherwise.
  for (const t of testFileStems) {
    if (importResolvedTests.has(t.relPath)) continue;

    const language = languageOf(t.relPath);
    const conv = conventionSibling(t.relPath, language, codeFileSet);
    if (conv && !isTestSupportPath(conv.relPath) && !isNonProductFile(conv.relPath)) {
      candidate_edges.push(
        makeCandidateEdge({
          from_external_id: t.relPath,
          to_external_id: conv.relPath,
          relationship_type: "MAY_RELATE_TO",
          evidence_strength: "weak",
          reason: conv.reason,
          confidence: conv.confidence,
          provenance: prov(t.relPath)
        })
      );
      continue;
    }
    // For a language with a strong test convention, a non-matching file is a
    // test-tree helper/shadow, not a behavior test (e.g. src/test/.../Owner.java
    // with no Test suffix). Under-link rather than resurrect the coarse global
    // stem matcher's cross-file false links. The stem fallback below stays for
    // TS/JS (resolver-missed) and unsupported languages only.
    if (isConventionLanguage(language)) continue;

    const candidates = codeFilesByStem.get(t.stem);
    if (!candidates || candidates.length === 0) continue;
    const sameDir = candidates.filter((c) => c.dir === t.dir);
    let target: { relPath: string; dir: string } | undefined;
    let confidence = 0;
    if (sameDir.length === 1) {
      target = sameDir[0];
      confidence = 0.6;
    } else if (sameDir.length === 0 && candidates.length === 1) {
      target = candidates[0];
      confidence = 0.4;
    } else {
      continue; // ambiguous (0 or >1 plausible sources) — do not guess
    }
    if (isTestSupportPath(target.relPath) || isNonProductFile(target.relPath)) continue; // helper/generated file named like the behavior is not coverage
    candidate_edges.push(
      makeCandidateEdge({
        from_external_id: t.relPath,
        to_external_id: target.relPath,
        relationship_type: "MAY_RELATE_TO",
        evidence_strength: "weak",
        reason: `Test and source share the basename stem "${t.stem}"`,
        confidence,
        provenance: prov(t.relPath)
      })
    );
  }

  // Ensure a pytest framework node when Python tests/conftest exist but no
  // explicit pytest config/dep was found (Python repos that rely on defaults).
  if (sawPythonTest && !frameworkIds.has("framework:pytest")) {
    addFramework("pytest", "test", "unit", pytestRef || repoScopeId);
  }

  // Semantic association pass: test names are useful "Associated" evidence when
  // file-stem/import heuristics miss cross-file behavior tests. This is still
  // weak candidate evidence only: it never mints hard COVERS/TESTED_BY proof.
  const existingSemanticTestLinks = new Set(
    candidate_edges
      .filter((e) => e.relationship_type === "MAY_BE_TESTED_BY" || e.relationship_type === "MAY_COVER")
      .map((e) => `${e.from_external_id}|${e.to_external_id}`)
  );
  const semanticTargets = nodes.filter((n) => n.kind === "UserFlow" || (n.kind === "CodeSymbol" && n.denominator_eligible === true));
  const testNodes = nodes.filter((n) => n.kind === "TestCase");
  if (semanticTargets.length > 0 && testNodes.length > 0) {
    const testTokensById = new Map<string, Set<string>>();
    const testsByToken = new Map<string, Set<GraphNode>>();
    const codeFolders = new Set<string>();
    for (const target of semanticTargets) {
      const folders = String(target.properties.file ?? "").split("/");
      folders.pop();
      for (const folder of folders) codeFolders.add(folder.toLowerCase());
    }
    for (const t of testNodes) {
      const names = Array.isArray(t.properties.test_names) ? t.properties.test_names.map(String).join(" ") : "";
      const tokens = textTokens(`${t.title ?? ""} ${names} ${testPathForNameMatch(String(t.properties.file ?? ""), codeFolders)}`);
      testTokensById.set(t.external_id, tokens);
      for (const token of tokens) {
        const bucket = testsByToken.get(token);
        if (bucket) bucket.add(t);
        else testsByToken.set(token, new Set([t]));
      }
    }
    for (const target of semanticTargets) {
      const examples = Array.isArray(target.properties.example_behaviors) ? target.properties.example_behaviors.map(String).join(" ") : "";
      const targetTokens = textTokens(
        `${target.title ?? ""} ${examples} ${target.properties.feature ?? ""} ${target.properties.area ?? ""} ${target.properties.file ?? ""}`
      );
      const candidateTests = new Set<GraphNode>();
      for (const token of targetTokens) for (const test of testsByToken.get(token) ?? []) candidateTests.add(test);
      const matches = [...candidateTests]
        .map((test) => ({ test, score: tokenJaccard(targetTokens, testTokensById.get(test.external_id) ?? new Set()) }))
        .filter((m) => m.score >= 0.28)
        .sort((a, b) => b.score - a.score || a.test.external_id.localeCompare(b.test.external_id))
        .slice(0, 3);
      for (const { test, score } of matches) {
        const key = `${target.external_id}|${test.external_id}`;
        if (existingSemanticTestLinks.has(key)) continue;
        existingSemanticTestLinks.add(key);
        candidate_edges.push(
          makeCandidateEdge({
            from_external_id: target.external_id,
            to_external_id: test.external_id,
            relationship_type: "MAY_BE_TESTED_BY",
            evidence_strength: "weak",
            reason: "Token overlap between behavior name/title and test names; associated only, never proof.",
            confidence: Math.round(score * 100) / 100,
            provenance: prov(target.provenance.source_ref ?? repoScopeId)
          })
        );
      }
    }
  }

  if (files.length === 0) {
    warnings.push("No analyzable files found. Check the path and .orangeproignore rules.");
  }
  if (flowsTruncated > 0) {
    warnings.push(
      `Inferred-behavior cap (${maxFlows}) reached; ${flowsTruncated} test file(s) were not turned into behavior anchors. Lower ORANGEPRO_MAX_FLOWS only to bound a run; the default scans all.`
    );
  }
  if (symbolFilesTruncated > 0) {
    warnings.push(
      `${symbolFilesTruncated} file(s) exceeded the per-file symbol cap (${MAX_SYMBOLS_PER_FILE} exports); exports beyond the cap are NOT in the coverage denominator.`
    );
  }
  if (filesCapHit) {
    warnings.push(
      `File-scan cap (${maxFiles}) reached; some files were not scanned. Raise ORANGEPRO_MAX_FILES to include them.`
    );
  }
  const filesNotAnalyzed = files.length - filesProcessed;
  const elapsedMs = now() - scanStartMs;
  if (budgetStopped) {
    warnings.push(
      `Analyze budget (${budgetMs}ms) reached after ${filesProcessed}/${files.length} files; ${filesNotAnalyzed} file(s) were NOT analyzed. Coverage is over a PARTIAL scan (a floor, not a complete headline). Raise ORANGEPRO_MAX_ANALYZE_MS, or scope with --base.`
    );
  }

  // tree-sitter downgrade disclosure: a configured grammar that FAILED to load (vs
  // simply never preloaded) means extraction silently fell back to the shallow regex
  // path for that language — surface it instead of serving a quietly-undercounted
  // denominator (Codex PR-1 HIGH). Only warns for languages actually present.
  const tsStatus = treeSitterStatus();
  let treeSitterDowngraded: string[] = [];
  if (tsStatus.failed.length > 0) {
    const codeLangs = new Set<string>();
    for (const n of nodes) {
      if (n.kind === "File" && n.properties.role === "code" && typeof n.properties.language === "string") {
        codeLangs.add(n.properties.language);
      }
    }
    treeSitterDowngraded = tsStatus.failed.filter((l) => codeLangs.has(l));
    if (treeSitterDowngraded.length > 0) {
      warnings.push(
        `tree-sitter grammar(s) failed to load for ${treeSitterDowngraded.join(", ")} — symbol extraction fell back to a SHALLOW regex path, so the coverage denominator for ${treeSitterDowngraded.join("/")} is undercounted. Reinstall the package (grammars ship with it) for accurate extraction.`
      );
    }
  }

  // Directories with no graph evidence at all (only non-code/test/config/doc files)
  // and a meaningful file count — the safest things to add to .orangeproignore to
  // speed up and de-noise analysis. Suggest-only; never auto-excluded.
  const NOISE_DIR_MIN = 25;
  const exclude_suggestions = [...dirTally.entries()]
    .filter(([dir, c]) => dir !== "(root)" && c.useful === 0 && c.other >= NOISE_DIR_MIN)
    .sort((a, b) => b[1].other - a[1].other)
    .slice(0, 10)
    .map(([path, c]) => ({ path, files: c.other, reason: `${c.other} files, none with code/test/config/doc evidence` }));

  const runtimeCoverage = applyRuntimeCoverage(root, files, nodes, goModulesByDir);
  const structuralClusters = buildStructuralClusters(nodes, edges, candidate_edges);
  const flows = enumerateFlows({ nodes, edges, candidate_edges, workspaceRoot: root });

  for (const [rel, reexports] of publicEntries.notFollowed) {
    const lines = reexports.map((entry) => entry.line);
    const entry: NotSupportedEntry = {
      code: "public_reexport_not_followed",
      name: [...new Set(reexports.map((r) => r.path))].sort().join(", "),
      start_line: Math.min(...lines),
      end_line: Math.max(...lines)
    };
    notSupportedByFile.set(rel, [...(notSupportedByFile.get(rel) ?? []), entry]);
  }
  const notSupportedByCode: Record<string, number> = {};
  let notSupportedTotal = 0;
  for (const entries of notSupportedByFile.values()) {
    for (const entry of entries) {
      notSupportedByCode[entry.code] = (notSupportedByCode[entry.code] ?? 0) + 1;
      notSupportedTotal++;
    }
  }

  const analysis = {
    test_files: testFiles,
    inferred_flows: flowIds.size,
    flows_truncated: flowsTruncated,
    max_inferred_flows: maxFlows,
    symbol_cap_hit: symbolCapHit,
    symbol_files_truncated: symbolFilesTruncated,
    excluded_boilerplate: excludedBoilerplate,
    files_scanned: filesProcessed,
    files_cap_hit: filesCapHit,
    max_files: maxFiles,
    max_symbols: maxSymbols,
    ...(budgetStopped
      ? { not_analyzed_due_to_budget: { files_not_analyzed: filesNotAnalyzed, elapsed_ms: elapsedMs, budget_ms: budgetMs as number } }
      : {}),
    ...(opts.parseCache
      ? { parse_cache: { hits: opts.parseCache.hits, misses: opts.parseCache.misses, hit_rate: opts.parseCache.hitRate() } }
      : {}),
    ...(opts.resolverCache
      ? { resolver_cache: { hits: opts.resolverCache.hits, misses: opts.resolverCache.misses, hit_rate: opts.resolverCache.hitRate() } }
      : {}),
    exclude_suggestions,
    ...(notSupportedTotal > 0
      ? {
          not_supported: {
            total: notSupportedTotal,
            by_code: Object.fromEntries(Object.entries(notSupportedByCode).sort(([x], [y]) => x.localeCompare(y))),
            files: Object.fromEntries([...notSupportedByFile.entries()].sort(([x], [y]) => x.localeCompare(y)))
          }
        }
      : {}),
    ...(behaviorContractsTotal
      ? {
          behavior_contracts: {
            total: behaviorContractsTotal,
            by_framework: Object.fromEntries([...behaviorContractsByFramework.entries()].sort(([a], [b]) => a.localeCompare(b))),
            by_kind: Object.fromEntries([...behaviorContractsByKind.entries()].sort(([a], [b]) => a.localeCompare(b))),
            handler_edges: behaviorContractsHandlerEdges
          }
        }
      : {}),
    ...(pythonDependencyEdges || pythonEndpointReachablePromoted || pythonStructuralContainersExcluded
      ? {
          python_structural_recalibration: {
            dependency_edges: pythonDependencyEdges,
            endpoint_reachable_promoted: pythonEndpointReachablePromoted,
            structural_containers_rank_excluded: pythonStructuralContainersExcluded
          }
        }
      : {}),
    flows,
    structural_clusters: structuralClusters,
    ...(tsStatus.loaded.length || tsStatus.failed.length
      ? { tree_sitter: { loaded: tsStatus.loaded, failed: tsStatus.failed, downgraded: treeSitterDowngraded } }
      : {}),
    ...(confirmedCoverage ? { confirmed_coverage: confirmedCoverage } : {}),
    ...(routeLinkCounts && (routeLinkCounts.routes > 0 || routeLinkCounts.requests > 0) ? { route_links: routeLinkCounts } : {}),
    ...(receiverCounts && receiverCounts.factories + receiverCounts.reexport_calls + receiverCounts.handler_name_candidates > 0 ? { receiver_links: receiverCounts } : {}),
    ...(runtimeCoverage ? { runtime_coverage: runtimeCoverage } : {}),
    ...(resolverMetrics
      ? {
          resolver_metrics: resolverMetrics,
          resolver_gate: {
            axis: "test_to_source" as const,
            threshold_pct: 80,
            pct: resolverMetrics.test_to_source.pct,
            // Raw-count ratio (display pct rounds, e.g. 79.96 -> 80.0) AND a
            // complete scan: a files-cap-truncated OR budget-stopped run measured
            // an unknown fraction of the repo, so it can never be declared defensible.
            defensible:
              !filesCapHit &&
              !budgetStopped &&
              resolverMetrics.test_to_source.n > 0 &&
              resolverMetrics.test_to_source.resolved / resolverMetrics.test_to_source.n >= 0.8
          }
        }
      : {})
  };

  return { nodes, edges, candidate_edges, sources: [source], warnings, file_entries, analysis };
}

/** The file itself, then the modules it only re-exports, followed up to three hops (cycles stop). */
function followReexports(startAbs: string, repoRoot: string, wsPkgs: Map<string, string>): string[] {
  const out: string[] = [startAbs];
  const seen = new Set<string>([startAbs]);
  let frontier = [startAbs];
  for (let hop = 0; hop < 3 && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const abs of frontier) {
      let text: string;
      try {
        text = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      for (const spec of reexportSpecifiers(text)) {
        const target = resolveSpecifier(spec, abs, repoRoot, wsPkgs);
        if (!target || seen.has(target)) continue;
        seen.add(target);
        out.push(target);
        next.push(target);
      }
    }
    frontier = next;
  }
  return out;
}
