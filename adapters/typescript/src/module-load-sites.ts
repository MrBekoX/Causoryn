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

/** The symbol an identifier names, an import alias followed to what it imports. */
function aliasTarget(checker: ts.TypeChecker, symbol: ts.Symbol | undefined): ts.Symbol | undefined {
  return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
}

/**
 * True when every value use of the import binding `name` reaches a `const enum` that TypeScript inlines: the binding is the enum
 * itself, or a namespace import whose every use is `ns.Enum` with `Enum` a const enum. tsc then drops the import; a build tool
 * that compiles one file at a time (esbuild, swc) keeps it. (`isolatedModules` and `verbatimModuleSyntax` keep the import in tsc
 * too; the worker reads only `verbatimModuleSyntax`, so under `isolatedModules` the load stays unproven: a recall cost.)
 */
function isInlinedConstEnumBinding(context: AnalysisContext, name: ts.Identifier, namespaceImport: boolean): boolean {
  if (context.compilerOptions.verbatimModuleSyntax === true) return false;
  const checker = context.checker;
  if (!namespaceImport) {
    const target = aliasTarget(checker, checker.getSymbolAtLocation(name));
    return target !== undefined && (target.flags & ts.SymbolFlags.ConstEnum) !== 0;
  }
  let uses = 0;
  const pending: ts.Node[] = [name.getSourceFile()];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (ts.isImportDeclaration(node)) continue;
    if (ts.isIdentifier(node) && node.text === name.text && node !== name && !inTypePosition(node)) {
      uses += 1;
      const parent = node.parent;
      if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node) return false;
      const member = aliasTarget(checker, checker.getSymbolAtLocation(parent.name));
      if (member === undefined || (member.flags & ts.SymbolFlags.ConstEnum) === 0) return false;
    }
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return uses > 0;
}

/**
 * True when whether the module is loaded depends on the build tool: a value import whose only used bindings are const enums
 * (`tsc` inlines them and drops the import, esbuild keeps it), or an `export { T } from "./x"` that names only types (`tsc`
 * drops the declaration, esbuild keeps it). The load is then no proof, and it is not an erased import either: the file it
 * names is neither proven loaded nor taken as an entry.
 */
function isBuildDependentLoad(context: AnalysisContext, site: ts.Node): boolean {
  const sourceFile = site.getSourceFile();
  if (!TS_EXTENSIONS.some((extension) => sourceFile.fileName.endsWith(extension)) || sourceFile.isDeclarationFile) return false;
  if (ts.isExportDeclaration(site)) {
    const clause = site.exportClause;
    if (clause === undefined || !ts.isNamedExports(clause) || clause.elements.length === 0) return false;
    return clause.elements.every((element) => {
      if (element.isTypeOnly) return true;
      const symbol = context.checker.getSymbolAtLocation(element.name);
      const target = aliasTarget(context.checker, symbol);
      return target !== undefined && target !== symbol && (target.flags & ts.SymbolFlags.Value) === 0 && (target.flags & ts.SymbolFlags.Type) !== 0;
    });
  }
  if (!ts.isImportDeclaration(site) || site.importClause === undefined) return false;
  const clause = site.importClause;
  const names: Array<{ readonly name: ts.Identifier; readonly namespaceImport: boolean }> = [];
  if (clause.name !== undefined) names.push({ name: clause.name, namespaceImport: false });
  const bindings = clause.namedBindings;
  if (bindings !== undefined) {
    if (ts.isNamespaceImport(bindings)) names.push({ name: bindings.name, namespaceImport: true });
    else for (const element of bindings.elements) if (!element.isTypeOnly) names.push({ name: element.name, namespaceImport: false });
  }
  const used = valueNamesOf(context, sourceFile);
  const usedNames = names.filter((binding) => used.has(binding.name.text));
  return usedNames.length > 0 && usedNames.every((binding) => isInlinedConstEnumBinding(context, binding.name, binding.namespaceImport));
}

/** True when the load statement or call proves nothing about whether the application loads the module: TypeScript erases it, or it depends on the build tool. */
export function loadProvesNothing(context: AnalysisContext, site: ts.Node): boolean {
  return isErasedImport(context, site) || isBuildDependentLoad(context, site);
}

/** True when the file tests `require.main === module` (either order, `==` or `===`): it is written to be run as an entry. */
export function testsRequireMain(file: ts.SourceFile): boolean {
  if (!/\brequire\s*\.\s*main\b/.test(file.text)) return false;
  const isRequireMain = (node: ts.Expression): boolean => ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" && node.name.text === "main";
  const isModule = (node: ts.Expression): boolean => ts.isIdentifier(node) && node.text === "module";
  const pending: ts.Node[] = [file];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)) {
      if ((isRequireMain(node.left) && isModule(node.right)) || (isModule(node.left) && isRequireMain(node.right))) return true;
    }
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return false;
}
