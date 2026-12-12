import ts from "typescript";

import { lazySlot, type AnalysisContext, type NodeRecord, type SourceEntry } from "./analyzer-graph.js";
import { walkPreOrder } from "./analyzer-primitives.js";
import { resolveSymbolRecord } from "./symbol-resolution.js";

/**
 * Methods dispatched at run time. A call `this.m()` runs the `m` of the receiver's own class (ECMA-262 13.3.2 property access
 * on the `this` value, then [[Get]] along the prototype chain), so when a class that extends the enclosing class declares its
 * own `m`, the call can reach that override. The TypeChecker binds the call to the declaration that is visible from the
 * enclosing class, which is only one of the candidates. A private name (`this.#m`) is bound lexically and `super.m` names the
 * parent's method, so neither is dispatched.
 */

export const MAX_OVERRIDE_CANDIDATES = 16;

export const OVERRIDE_REASON =
  "The call goes through `this`; a class of the analysis set that extends the enclosing class declares a member of the same name, so the call can reach the override at run time (the type checker binds it to the declaration visible from the enclosing class).";

/** The descendants of every class-like declaration of the analysis set, keyed by the class symbol, collected once per analysis. */
export interface SubclassIndex {
  readonly descendants: ReadonlyMap<ts.Symbol, readonly ts.ClassLikeDeclaration[]>;
  /** The classes that name a class in an `implements` clause, keyed by the implemented class and its ancestors (a class that implements `B`, which extends `C`, also matches `C`). A value typed as the implemented class may be one of them. */
  readonly implementers: ReadonlyMap<ts.Symbol, readonly ts.ClassLikeDeclaration[]>;
}

function flattenBaseTypes(type: ts.Type): readonly ts.Type[] {
  return type.isIntersection() || type.isUnion() ? type.types.flatMap(flattenBaseTypes) : [type];
}

/** The class symbols a class extends, transitively, by the checker's base types (a mixin result and a generic base included). */
export function ancestorSymbolsOf(checker: ts.TypeChecker, type: ts.Type): readonly ts.Symbol[] {
  const found = new Set<ts.Symbol>();
  const pending: ts.Type[] = [type];
  const seen = new Set<ts.Type>();
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (seen.has(current) || seen.size > 256) continue;
    seen.add(current);
    const target = (current as ts.TypeReference).target ?? current;
    if (!target.isClass()) continue;
    for (const base of checker.getBaseTypes(target as ts.InterfaceType)) {
      for (const part of flattenBaseTypes(base)) {
        const symbol = part.getSymbol();
        if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Class) !== 0) found.add(symbol);
        pending.push(part);
      }
    }
  }
  return [...found];
}

function buildSubclassIndex(context: AnalysisContext): SubclassIndex {
  const descendants = new Map<ts.Symbol, ts.ClassLikeDeclaration[]>();
  const implementers = new Map<ts.Symbol, ts.ClassLikeDeclaration[]>();
  const addImplementer = (symbol: ts.Symbol, node: ts.ClassLikeDeclaration): void => {
    const list = implementers.get(symbol);
    if (list === undefined) implementers.set(symbol, [node]);
    else if (!list.includes(node)) list.push(node);
  };
  for (const entry of context.entryByRelativePath.values()) {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined) continue;
    try {
      walkPreOrder<undefined>(sourceFile, undefined, (node) => {
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
          if (node.heritageClauses?.some((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword) === true) {
            const type = context.checker.getTypeAtLocation(node);
            for (const ancestor of ancestorSymbolsOf(context.checker, type)) {
              const list = descendants.get(ancestor);
              if (list === undefined) descendants.set(ancestor, [node]);
              else list.push(node);
            }
          }
          for (const clause of node.heritageClauses ?? []) {
            if (clause.token !== ts.SyntaxKind.ImplementsKeyword) continue;
            for (const typeNode of clause.types) {
              const implemented = context.checker.getTypeAtLocation(typeNode).getSymbol();
              if (implemented === undefined || (implemented.flags & ts.SymbolFlags.Class) === 0) continue;
              addImplementer(implemented, node);
              for (const ancestor of ancestorSymbolsOf(context.checker, context.checker.getTypeAtLocation(typeNode))) addImplementer(ancestor, node);
            }
          }
        }
        return undefined;
      });
    } catch {
      // a file the walk cannot finish keeps the classes found so far
    }
  }
  return { descendants, implementers };
}

/** Cached class hierarchy index for the analysis run. */
export function subclassIndexOf(context: AnalysisContext): SubclassIndex {
  return lazySlot(context, "subclassIndex", () => buildSubclassIndex(context));
}

/** The class a `this` expression at `node` stands for, or undefined when `this` is not the instance (or class) of a class member. */
function enclosingClassOfThis(node: ts.Node): { readonly owner: ts.ClassLikeDeclaration; readonly isStatic: boolean } | undefined {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (ts.isArrowFunction(current)) continue;
    if (ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isSourceFile(current) || ts.isModuleDeclaration(current)) return undefined;
    if (ts.isObjectLiteralExpression(current)) return undefined;
    if (ts.isClassStaticBlockDeclaration(current)) {
      return ts.isClassLike(current.parent) ? { owner: current.parent, isStatic: true } : undefined;
    }
    if (ts.isPropertyDeclaration(current) || ts.isMethodDeclaration(current) || ts.isGetAccessorDeclaration(current) || ts.isSetAccessorDeclaration(current) || ts.isConstructorDeclaration(current)) {
      if (!ts.isClassLike(current.parent)) return undefined;
      const isStatic = ts.canHaveModifiers(current) && (ts.getModifiers(current)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ?? false);
      return { owner: current.parent, isStatic };
    }
  }
  return undefined;
}

export function memberNameOf(member: ts.ClassElement): string | undefined {
  const name = member.name;
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

export function isStaticMember(member: ts.ClassElement): boolean {
  return ts.canHaveModifiers(member) && (ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ?? false);
}

/** The member name a `this.m` / `this["m"]` callee asks for; undefined for a private name or a computed key. */
function calleeMemberName(callee: ts.Expression): string | undefined {
  let expression = callee;
  while (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression)) expression = expression.expression;
  if (ts.isPropertyAccessExpression(expression) && expression.expression.kind === ts.SyntaxKind.ThisKeyword) {
    return ts.isIdentifier(expression.name) ? expression.name.text : undefined;
  }
  if (ts.isElementAccessExpression(expression) && expression.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isStringLiteralLike(expression.argumentExpression)) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

/** The `new X(...)` expressions of the analysis set by the class symbol they name (an import alias unwrapped), collected once per analysis. */
function instantiationIndex(context: AnalysisContext): ReadonlyMap<ts.Symbol, readonly ts.NewExpression[]> {
  return lazySlot(context, "instantiations", () => {
    const found = new Map<ts.Symbol, ts.NewExpression[]>();
    for (const entry of context.entryByRelativePath.values()) {
      const sourceFile = entry.sourceFile;
      if (sourceFile === undefined) continue;
      walkPreOrder<undefined>(sourceFile, undefined, (node) => {
        if (ts.isNewExpression(node)) {
          const raw = context.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression);
          const symbol = raw === undefined ? undefined : (raw.flags & ts.SymbolFlags.Alias) !== 0 ? context.checker.getAliasedSymbol(raw) : raw;
          if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Class) !== 0) {
            const list = found.get(symbol);
            if (list === undefined) found.set(symbol, [node]);
            else list.push(node);
          }
        }
        return undefined;
      });
    }
    return found;
  });
}

/**
 * The `new` expressions that answer a call to `member` of `declaration` (an override of a class nobody builds never answers a call):
 * the builds of `declaration` itself and of every descendant that inherits `member` from it. A descendant that declares `member`
 * again, and a descendant below such a class, runs its own (nearest) declaration instead (ECMA-262 [[Get]] along the prototype
 * chain), so a build of it is no build of `declaration`'s version.
 */
export function instantiationsOfClass(context: AnalysisContext, declaration: ts.ClassLikeDeclaration, member: ts.ClassElement): readonly ts.NewExpression[] {
  const symbolOf = (candidate: ts.ClassLikeDeclaration): ts.Symbol | undefined => (candidate.name === undefined ? undefined : context.checker.getSymbolAtLocation(candidate.name));
  const index = instantiationIndex(context);
  const own = symbolOf(declaration);
  if (own === undefined) return [];
  const found = [...(index.get(own) ?? [])];
  const descendants = lazySlot(context, "subclassIndex", () => buildSubclassIndex(context)).descendants.get(own) ?? [];
  const name = memberNameOf(member);
  const isStatic = isStaticMember(member);
  const declaresAgain = (candidate: ts.ClassLikeDeclaration): boolean => candidate.members.some((other) => memberNameOf(other) === name && isStaticMember(other) === isStatic);
  const bySymbol = new Map<ts.Symbol, ts.ClassLikeDeclaration>();
  for (const subclass of descendants) {
    const symbol = symbolOf(subclass);
    if (symbol !== undefined) bySymbol.set(symbol, subclass);
  }
  for (const [symbol, subclass] of bySymbol) {
    if (name !== undefined) {
      if (declaresAgain(subclass)) continue;
      // a class between the built one and `declaration` that declares the member again answers instead
      const between = ancestorSymbolsOf(context.checker, context.checker.getTypeAtLocation(subclass));
      if (between.some((ancestor) => ancestor !== symbol && bySymbol.has(ancestor) && declaresAgain(bySymbol.get(ancestor) as ts.ClassLikeDeclaration))) continue;
    }
    found.push(...(index.get(symbol) ?? []));
  }
  return found;
}

/**
 * How many concrete classes (not `abstract`) of the set are `declaration` or extend it. A creation site in a member of `declaration`
 * (a field initializer, a constructor) runs once per object of each of them.
 */
export function concreteClassCountOf(context: AnalysisContext, declaration: ts.ClassLikeDeclaration): number {
  const isAbstract = (candidate: ts.ClassLikeDeclaration): boolean => ts.canHaveModifiers(candidate) && (ts.getModifiers(candidate)?.some((modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword) ?? false);
  const own = declaration.name === undefined ? undefined : context.checker.getSymbolAtLocation(declaration.name);
  const descendants = own === undefined ? [] : (lazySlot(context, "subclassIndex", () => buildSubclassIndex(context)).descendants.get(own) ?? []);
  return [declaration, ...descendants].filter((candidate) => !isAbstract(candidate)).length;
}

/**
 * Whether code at `site` (inside an instance member of a class) runs for an object that `new built(...)` creates. It does when the member's class is `built` or one of its ancestors and no class
 * between them declares the member again (an override may or may not call it: "unknown"); it does not when the class is a descendant of `built` or unrelated (a different object). A site outside an
 * instance member of a class, or in a member with a computed name, is "unknown".
 */
export function runsForBuiltClass(context: AnalysisContext, site: ts.Node, built: ts.ClassLikeDeclaration): "run" | "not" | "unknown" {
  let member: ts.ClassElement | undefined;
  for (let current: ts.Node | undefined = site.parent; current !== undefined; current = current.parent) {
    if (ts.isClassLike(current)) {
      if (member === undefined || isStaticMember(member)) return "unknown";
      // A constructor and a field initializer of a base class run for every object of a subclass (a subclass constructor calls `super()`, a subclass field defines its own property besides); a method may be overridden.
      const always = ts.isConstructorDeclaration(member) || ts.isPropertyDeclaration(member);
      const name = always ? "" : memberNameOf(member);
      if (name === undefined) return "unknown";
      if (current === built) return "run";
      if (current.name === undefined || built.name === undefined) return "unknown";
      const owner = context.checker.getSymbolAtLocation(current.name);
      const builtSymbol = context.checker.getSymbolAtLocation(built.name);
      if (owner === undefined || builtSymbol === undefined) return "unknown";
      const ancestors = ancestorSymbolsOf(context.checker, context.checker.getTypeAtLocation(built));
      if (!ancestors.includes(owner)) return "not";
      if (always) return "run";
      const declaresAgain = (candidate: ts.ClassLikeDeclaration): boolean => candidate.members.some((other) => memberNameOf(other) === name && isStaticMember(other) === false);
      if (declaresAgain(built)) return "unknown";
      for (const ancestor of ancestors) {
        if (ancestor === owner) continue;
        const declaration: ts.ClassLikeDeclaration | undefined = ancestor.getDeclarations()?.find(ts.isClassLike);
        if (declaration !== undefined && declaration.name !== undefined && declaresAgain(declaration) && ancestorSymbolsOf(context.checker, context.checker.getTypeAtLocation(declaration)).includes(owner)) return "unknown";
      }
      return "run";
    }
    if (ts.isPropertyDeclaration(current) || ts.isMethodDeclaration(current) || ts.isConstructorDeclaration(current) || ts.isGetAccessorDeclaration(current) || ts.isSetAccessorDeclaration(current)) {
      if (ts.isClassLike(current.parent)) member = current;
    } else if (ts.isClassStaticBlockDeclaration(current)) return "unknown";
  }
  return "unknown";
}

/** True when a class of the set that extends the class of `member` declares a member of the same name and kind again (a call through any receiver of that class may run the override). */
export function overriddenAgain(context: AnalysisContext, member: ts.ClassElement): boolean {
  const owner = member.parent;
  if (!ts.isClassLike(owner) || owner.name === undefined) return false;
  const own = context.checker.getSymbolAtLocation(owner.name);
  if (own === undefined) return false;
  const name = memberNameOf(member);
  if (name === undefined) return false;
  const isStatic = isStaticMember(member);
  const index = lazySlot(context, "subclassIndex", () => buildSubclassIndex(context));
  const declaresAgain = (candidate: ts.ClassLikeDeclaration): boolean => candidate.members.some((other) => memberNameOf(other) === name && isStaticMember(other) === isStatic);
  if ((index.descendants.get(own) ?? []).some(declaresAgain)) return true;
  // A class that `implements` the class (a value typed as the class may be an instance of it, TypeScript structural typing) or extends such a class.
  for (const implementer of index.implementers.get(own) ?? []) {
    if (declaresAgain(implementer)) return true;
    const implementerSymbol = implementer.name === undefined ? undefined : context.checker.getSymbolAtLocation(implementer.name);
    if (implementerSymbol !== undefined && (index.descendants.get(implementerSymbol) ?? []).some(declaresAgain)) return true;
  }
  return false;
}

type OverridingMember = ts.MethodDeclaration | ts.PropertyDeclaration | ts.GetAccessorDeclaration;

/** The members of the classes that extend the enclosing class of `this.m(...)` and declare `m` themselves (undefined when `call` is no such call, or nothing overrides). */
export function overridingMembersOfThisCall(context: AnalysisContext, call: ts.CallExpression): readonly OverridingMember[] | undefined {
  const name = calleeMemberName(call.expression);
  if (name === undefined) return undefined;
  const site = enclosingClassOfThis(call);
  if (site === undefined) return undefined;
  const ownerSymbol = context.checker.getTypeAtLocation(site.owner).getSymbol();
  if (ownerSymbol === undefined) return undefined;
  const index = lazySlot(context, "subclassIndex", () => buildSubclassIndex(context));
  const subclasses = index.descendants.get(ownerSymbol);
  if (subclasses === undefined) return undefined;
  const found: OverridingMember[] = [];
  for (const subclass of subclasses) {
    for (const member of subclass.members) {
      if (memberNameOf(member) !== name || isStaticMember(member) !== site.isStatic) continue;
      if (!ts.isMethodDeclaration(member) && !ts.isPropertyDeclaration(member) && !ts.isGetAccessorDeclaration(member)) continue;
      found.push(member);
    }
  }
  return found.length === 0 ? undefined : found;
}

/**
 * When `call` is `this.m(...)` in a member of class `E` and a class that extends `E` declares `m` itself, the call can reach
 * that override: the candidates are the visible target and every override. Undefined when no override exists.
 */
export function overriddenThisCall(
  context: AnalysisContext,
  entry: SourceEntry,
  call: ts.CallExpression,
  target: NodeRecord,
): { readonly candidates: readonly string[]; readonly reason: string } | undefined {
  const members = overridingMembersOfThisCall(context, call);
  if (members === undefined) return undefined;
  const overrides = new Set<string>();
  for (const member of members) {
    const symbol = context.checker.getSymbolAtLocation(member.name);
    const record = resolveSymbolRecord(context, entry, symbol, member);
    if (record !== undefined) overrides.add(record.node.qualifiedName);
  }
  // Sorted, so that the order of the source files does not show in the output.
  const sorted = [...overrides].filter((candidate) => candidate !== target.node.qualifiedName).sort().slice(0, MAX_OVERRIDE_CANDIDATES);
  return { candidates: [target.node.qualifiedName, ...sorted], reason: OVERRIDE_REASON };
}
