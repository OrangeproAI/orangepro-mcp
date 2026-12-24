import { readFileSync } from "node:fs";
import ts from "typescript";

/**
 * Pairing only: the files that define classes a test can reach without importing them.
 *   - the base classes, up the `extends` chain, of every class a module declares;
 *   - for a fixture module (a const initialised by `<x>.extend<T>(…)`), the classes T names
 *     for its fixtures, and their base classes.
 * Read from syntax and import specifiers only. A pair adds no link by itself: the confirmer
 * (`confirm.ts`) decides every link with the type checker.
 */
export type ResolveSpecifier = (spec: string, fromAbs: string) => string | null;
export type FollowReexports = (abs: string) => string[];

const MAX_DEPTH = 8;

export class ClassPairing {
  private readonly parsed = new Map<string, ts.SourceFile | null>();
  private readonly related = new Map<string, string[]>();

  constructor(private readonly resolve: ResolveSpecifier, private readonly follow: FollowReexports) {}

  /** Files with classes reachable from `moduleAbs` as above, `moduleAbs` itself excluded. */
  relatedFiles(moduleAbs: string): string[] {
    const cached = this.related.get(moduleAbs);
    if (cached) return cached;
    this.related.set(moduleAbs, []); // cycle guard
    const out = new Set<string>();
    const sf = this.parse(moduleAbs);
    if (sf) {
      for (const st of sf.statements) {
        if (ts.isClassDeclaration(st) && st.name) this.addBaseFiles(moduleAbs, st.name.text, out);
      }
      for (const [abs, className] of this.fixtureClasses(sf, moduleAbs)) {
        out.add(abs);
        this.addBaseFiles(abs, className, out);
      }
    }
    out.delete(moduleAbs);
    const result = [...out].sort();
    this.related.set(moduleAbs, result);
    return result;
  }

  private parse(abs: string): ts.SourceFile | null {
    if (this.parsed.has(abs)) return this.parsed.get(abs) ?? null;
    let sf: ts.SourceFile | null = null;
    if (/\.(m|c)?[jt]sx?$/.test(abs)) {
      try {
        const kind = /\.(m|c)?tsx$|\.jsx$/.test(abs) ? ts.ScriptKind.TSX : /\.(m|c)?js$/.test(abs) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
        sf = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true, kind);
      } catch {
        sf = null;
      }
    }
    this.parsed.set(abs, sf);
    return sf;
  }

  /** The class declaration named `name` that `fromAbs` sees: local, or through an import. */
  private classFiles(fromAbs: string, name: string): Array<[string, string]> {
    const sf = this.parse(fromAbs);
    if (!sf) return [];
    for (const st of sf.statements) {
      if (ts.isClassDeclaration(st) && st.name?.text === name) return [[fromAbs, name]];
    }
    const found = this.importOf(sf, fromAbs, name);
    if (!found) return [];
    const out: Array<[string, string]> = [];
    for (const abs of this.follow(found.abs)) {
      const target = this.parse(abs);
      if (!target) continue;
      for (const st of target.statements) {
        if (!ts.isClassDeclaration(st)) continue;
        const isDefault = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
        if ((found.importedName === "default" && isDefault) || st.name?.text === found.importedName) {
          if (st.name) out.push([abs, st.name.text]);
        }
      }
    }
    return out;
  }

  private importOf(sf: ts.SourceFile, fromAbs: string, localName: string): { abs: string; importedName: string } | null {
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteralLike(st.moduleSpecifier)) continue;
      let importedName: string | null = null;
      if (st.importClause.name?.text === localName) importedName = "default";
      const named = st.importClause.namedBindings;
      if (!importedName && named && ts.isNamedImports(named)) {
        const el = named.elements.find((e) => e.name.text === localName);
        if (el) importedName = (el.propertyName ?? el.name).text;
      }
      if (!importedName) continue;
      const abs = this.resolve(st.moduleSpecifier.text, fromAbs);
      return abs ? { abs, importedName } : null;
    }
    return null;
  }

  private addBaseFiles(abs: string, className: string, out: Set<string>, seen = new Set<string>(), depth = 0): void {
    const key = `${abs}\u0000${className}`;
    if (depth >= MAX_DEPTH || seen.has(key)) return;
    seen.add(key);
    const sf = this.parse(abs);
    const cls = sf?.statements.find((st): st is ts.ClassDeclaration => ts.isClassDeclaration(st) && st.name?.text === className);
    const base = cls?.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    if (!base || !ts.isIdentifier(base.expression)) return;
    for (const [baseAbs, baseName] of this.classFiles(abs, base.expression.text)) {
      out.add(baseAbs);
      this.addBaseFiles(baseAbs, baseName, out, seen, depth + 1);
    }
  }

  /** [file, class] for every class a fixture module's `extend<T>` names in T. */
  private fixtureClasses(sf: ts.SourceFile, abs: string): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const decl of st.declarationList.declarations) {
        let init = decl.initializer;
        while (init && (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isSatisfiesExpression(init))) init = init.expression;
        if (
          !init ||
          !ts.isCallExpression(init) ||
          !ts.isPropertyAccessExpression(init.expression) ||
          init.expression.name.text !== "extend" ||
          init.typeArguments?.length !== 1
        ) {
          continue;
        }
        const members = this.typeMembers(init.typeArguments[0], sf, abs);
        if (!members) continue;
        for (const [typeName, fromAbs] of members) out.push(...this.classFiles(fromAbs, typeName));
      }
    }
    return out;
  }

  /** [type name, file it is written in] for each `key: TypeName` member of T. */
  private typeMembers(node: ts.TypeNode, sf: ts.SourceFile, abs: string): Array<[string, string]> | null {
    const read = (members: readonly ts.TypeElement[], at: string): Array<[string, string]> => {
      const out: Array<[string, string]> = [];
      for (const m of members) {
        if (ts.isPropertySignature(m) && m.type && ts.isTypeReferenceNode(m.type) && ts.isIdentifier(m.type.typeName)) {
          out.push([m.type.typeName.text, at]);
        }
      }
      return out;
    };
    if (ts.isTypeLiteralNode(node)) return read(node.members, abs);
    if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) return null;
    const name = node.typeName.text;
    const local = (file: ts.SourceFile, at: string, typeName: string): Array<[string, string]> | null => {
      for (const st of file.statements) {
        if (ts.isTypeAliasDeclaration(st) && st.name.text === typeName && ts.isTypeLiteralNode(st.type)) return read(st.type.members, at);
        if (ts.isInterfaceDeclaration(st) && st.name.text === typeName) return read(st.members, at);
      }
      return null;
    };
    const here = local(sf, abs, name);
    if (here) return here;
    const imported = this.importOf(sf, abs, name);
    if (!imported) return null;
    for (const file of this.follow(imported.abs)) {
      const target = this.parse(file);
      const found = target ? local(target, file, imported.importedName) : null;
      if (found) return found;
    }
    return null;
  }
}
