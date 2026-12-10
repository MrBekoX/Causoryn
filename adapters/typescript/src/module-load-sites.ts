import ts from "typescript";

import { lazySlot, type AnalysisContext } from "./analyzer-graph.js";
import { canonicalPath } from "./analyzer-primitives.js";
import { collectModuleSpecifiers } from "./extract-imports.js";

/**
 * Where a module is loaded. A module-level statement runs when the module is evaluated, and a module is evaluated when
 * something loads it: a static `import` or `export ... from`, `import x = require(...)`, a `require(...)` call or an
 * `import(...)` call (ECMA-262 16.2.1 module evaluation; Node.js CommonJS `require`). The index lists, for every file of the
 * analysis set, the statements or calls of the set that load it. Type-only imports and exports are not loads (they are erased).
 * A value import that the file never uses as a value is erased too by TypeScript (the compiler drops it unless
 * `verbatimModuleSyntax`, `preserveValueImports` or `importsNotUsedAsValues: preserve` is set); `isErasedImport` reads that
 * from the use of the imported names in the same file, by name.
 */

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

export function loadSitesIndex(context: AnalysisContext): ReadonlyMap<ts.SourceFile, readonly ts.Node[]> {
  return lazySlot(context, "moduleLoadSites", () => {
    const index = new Map<ts.SourceFile, ts.Node[]>();
    for (const entry of context.entryByRelativePath.values()) {
      const sourceFile = entry.sourceFile;
      if (sourceFile === undefined) continue;
      for (const specifier of collectModuleSpecifiers(sourceFile)) {
        const holder = specifier.node.parent;
        if ((ts.isImportDeclaration(holder) && holder.importClause?.isTypeOnly === true) || (ts.isExportDeclaration(holder) && holder.isTypeOnly)) continue;
        const resolved = context.resolveModule(specifier.text, sourceFile.fileName);
        const target = resolved === undefined ? undefined : context.entries.get(canonicalPath(resolved.resolvedFileName))?.sourceFile;
        if (target === undefined || target === sourceFile) continue;
        const site = ts.isExternalModuleReference(holder) ? holder.parent : holder;
        const list = index.get(target);
        if (list === undefined) index.set(target, [site]);
        else if (!list.includes(site)) list.push(site);
      }
    }
    return index;
  });
}

/** True when a file of the set loads a module by a computed specifier (`require(name)`, `import(path)`): then a file that no static load names may be loaded by it, so it is not taken as an entry. */
export function hasComputedLoad(context: AnalysisContext): boolean {
  return lazySlot(context, "moduleComputedLoad", () => {
    for (const entry of context.entryByRelativePath.values()) {
      const sourceFile = entry.sourceFile;
      if (sourceFile === undefined || !/\b(?:require|import)\s*\(/.test(entry.content)) continue;
      const pending: ts.Node[] = [sourceFile];
      for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
        if (ts.isCallExpression(node) && node.arguments.length > 0 && !ts.isStringLiteralLike(node.arguments[0] as ts.Expression)) {
          const callee = node.expression;
          if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) return true;
        }
        ts.forEachChild(node, (child) => {
          pending.push(child);
        });
      }
    }
    return false;
  });
}

/** True for an identifier that stands in a type position (a type annotation, `typeof x` in a type, `implements`, an interface `extends`, a type argument). */
function inTypePosition(identifier: ts.Identifier): boolean {
  for (let child: ts.Node = identifier, parent: ts.Node | undefined = identifier.parent; parent !== undefined; child = parent, parent = parent.parent) {
    if (ts.isExpressionWithTypeArguments(parent)) {
      const clause = parent.parent;
      return !(child === parent.expression && ts.isHeritageClause(clause) && clause.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(clause.parent));
    }
    if (ts.isTypeNode(parent)) return true;
  }
  return false;
}

/** The names a TS file uses in value positions outside its import declarations, collected once per file. */
function valueNamesOf(context: AnalysisContext, sourceFile: ts.SourceFile): ReadonlySet<string> {
  const memo = lazySlot(context, "moduleValueNames", () => new Map<ts.SourceFile, ReadonlySet<string>>());
  const known = memo.get(sourceFile);
  if (known !== undefined) return known;
  const names = new Set<string>();
  const pending: ts.Node[] = [sourceFile];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (ts.isImportDeclaration(node)) continue;
    if (ts.isIdentifier(node) && !inTypePosition(node)) names.add(node.text);
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  memo.set(sourceFile, names);
  return names;
}

/** True when TypeScript erases the import declaration (every binding is unused as a value, or the clause is `import type`-like), so it loads nothing at run time. */
export function isErasedImport(context: AnalysisContext, site: ts.Node): boolean {
  if (!ts.isImportDeclaration(site) || site.importClause === undefined) return false;
  const sourceFile = site.getSourceFile();
  if (!TS_EXTENSIONS.some((extension) => sourceFile.fileName.endsWith(extension)) || sourceFile.isDeclarationFile) return false;
  const options = context.compilerOptions;
  if (options.verbatimModuleSyntax === true || options.preserveValueImports === true || options.importsNotUsedAsValues === ts.ImportsNotUsedAsValues.Preserve) return false;
  const clause = site.importClause;
  const locals: string[] = [];
  if (clause.name !== undefined) locals.push(clause.name.text);
  const bindings = clause.namedBindings;
  if (bindings !== undefined) {
    if (ts.isNamespaceImport(bindings)) locals.push(bindings.name.text);
    else for (const element of bindings.elements) if (!element.isTypeOnly) locals.push(element.name.text);
  }
  const used = valueNamesOf(context, sourceFile);
  return !locals.some((name) => used.has(name));
}
