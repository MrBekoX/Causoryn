import ts from "typescript";

import type { AnalysisContext, SourceEntry } from "./analyzer-graph.js";
import { isStaticRequireCall, unwrapAliasSymbol, walkPreOrder } from "./analyzer-primitives.js";
import { instantiationsOfClass, overriddenAgain, overridingMembersOfThisCall } from "./dispatch-overrides.js";
import { unwrap } from "./express-bindings.js";
import { isRebound, writtenSymbolsOf } from "./reassigned-callees.js";

/** The class member a function declaration stands for: the method itself, or the property whose initializer is the function. */
function memberOfFunction(declaration: ts.Node): ts.ClassElement | undefined {
  if (ts.isMethodDeclaration(declaration)) return ts.isClassLike(declaration.parent) ? declaration : undefined;
  if ((ts.isArrowFunction(declaration) || ts.isFunctionExpression(declaration)) && ts.isPropertyDeclaration(declaration.parent) && declaration.parent.initializer === declaration && ts.isClassLike(declaration.parent.parent)) return declaration.parent;
  return undefined;
}

/** True for `receiver.m(...)` (a property access, the receiver neither `this` nor `super`) whose `m` is an instance member of a class. */
function receiverCallMayDispatch(call: ts.CallExpression, declaration: ts.Node): boolean {
  const member = memberOfFunction(declaration);
  if (member === undefined || isStaticClassMember(member)) return false;
  const callee = unwrap(call.expression);
  return ts.isPropertyAccessExpression(callee) && callee.expression.kind !== ts.SyntaxKind.ThisKeyword && callee.expression.kind !== ts.SyntaxKind.SuperKeyword;
}

function isStaticClassMember(member: ts.ClassElement): boolean {
  return ts.canHaveModifiers(member) && (ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ?? false);
}

/**
 * True when `node` runs while an object is being built: in a constructor or in the initializer of an instance field. An arrow function there
 * keeps the same `this`, but its body runs while building only when it is invoked in place (an IIFE); an arrow that is stored (`start = () => ...`,
 * `this.start = () => ...`, a callback) runs when it is called later, so it proves nothing.
 */
function runsWhileBuilding(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (ts.isArrowFunction(current)) {
      let outer: ts.Node = current.parent;
      while (ts.isParenthesizedExpression(outer)) outer = outer.parent;
      if (!(ts.isCallExpression(outer) && unwrap(outer.expression) === current)) return false;
      continue;
    }
    if (ts.isConstructorDeclaration(current)) return true;
    if (ts.isPropertyDeclaration(current)) return !isStaticClassMember(current);
    if (ts.isFunctionLike(current) || ts.isClassStaticBlockDeclaration(current) || ts.isSourceFile(current)) return false;
  }
  return false;
}

/**
 * True when a `var` named `name` is declared more than once in its function scope (`var f = require("./a"); if (x) { var f = require("./b"); }`). The checker gives
 * the two `require` bindings of a JavaScript file separate alias symbols, so the later declaration is not seen as a write of the first.
 */
function redeclaredVariable(symbol: ts.Symbol, name: string): boolean {
  const first = (symbol.getDeclarations() ?? []).find(ts.isVariableDeclaration);
  if (first === undefined || (ts.getCombinedNodeFlags(first) & ts.NodeFlags.BlockScoped) !== 0) return false;
  const scope = ts.findAncestor(first, (node) => ts.isFunctionLike(node) || ts.isSourceFile(node) || ts.isModuleBlock(node));
  if (scope === undefined) return false;
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (node !== scope && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && (ts.getCombinedNodeFlags(node) & ts.NodeFlags.BlockScoped) === 0) count += 1;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(scope, visit);
  return count > 1;
}

/**
 * The call sites of the functions of the analysis set, found by symbol. A call is a call site of a function only when its
 * callee names that function (an import or `require` binding, `const x = fn`, a destructured `require` or `await import`,
 * `module.exports = function`, `exports.x =`, `require("./x")(app)`, an IIFE, `this.m`) and the resolved signature agrees. A call
 * through a loop variable, a parameter, an element access, a ternary result or an array element passes the function as a value.
 */
export class CallSiteIndex {
  private sites: Map<ts.Node, ts.CallExpression[]> | undefined;
  /** For a method that a subclass overrides: the `this.m()` calls that the override may answer instead (they prove nothing for the lexical method). */
  private readonly dispatched = new Map<ts.Node, Set<ts.CallExpression>>();
  /** For an override that the index reaches through run-time dispatch: the `new` expressions that build its class (it answers only when one of them runs). */
  private readonly builds = new Map<ts.Node, readonly ts.NewExpression[]>();
  private readonly checker: ts.TypeChecker;

  constructor(
    private readonly context: AnalysisContext,
    private readonly moduleEntry: (specifier: string, from: ts.SourceFile) => SourceEntry | undefined,
    private readonly moduleValue: (entry: SourceEntry) => ts.Expression | undefined,
  ) {
    this.checker = context.checker;
  }

  /** The `this.m()` calls that a subclass override may answer instead of `method` (no proof for `method`). */
  dispatchedCallsOf(method: ts.Node): ReadonlySet<ts.CallExpression> | undefined {
    this.sitesOf(method);
    return this.dispatched.get(method);
  }

  /** The `new` expressions that build the class of an override reached through dispatch (an override answers only when one of them runs). */
  buildsOf(override: ts.Node): readonly ts.NewExpression[] | undefined {
    this.sitesOf(override);
    return this.builds.get(override);
  }

  /** The calls that name `functionLike` by symbol. A `this.m()` call whose method a subclass of the set overrides is a call site of each override whose class is built (run-time dispatch), and proves nothing for `m`. */
  sitesOf(functionLike: ts.Node): readonly ts.CallExpression[] {
    if (this.sites === undefined) {
      const index = new Map<ts.Node, ts.CallExpression[]>();
      const add = (key: ts.Node, call: ts.CallExpression): void => {
        const sites = index.get(key);
        if (sites === undefined) index.set(key, [call]);
        else if (!sites.includes(call)) sites.push(call);
      };
      for (const entry of this.context.entryByRelativePath.values()) {
        const sourceFile = entry.sourceFile;
        if (sourceFile === undefined) continue;
        walkPreOrder<undefined>(sourceFile, undefined, (node) => {
          if (!ts.isCallExpression(node)) return undefined;
          const declaration = this.checker.getResolvedSignature(node)?.declaration;
          if (declaration === undefined || this.functionOfExpression(node.expression, 0) !== declaration) return undefined;
          add(declaration, node);
          const markDispatched = (): void => {
            const dispatched = this.dispatched.get(declaration) ?? new Set<ts.CallExpression>();
            dispatched.add(node);
            this.dispatched.set(declaration, dispatched);
          };
          // `receiver.m()` on a receiver other than `this` / `super`: the receiver's run-time class may be a subclass that declares `m` again, so the call proves nothing for the lexical `m`.
          if (receiverCallMayDispatch(node, declaration) && overriddenAgain(this.context, memberOfFunction(declaration) as ts.ClassElement)) markDispatched();
          const overrides = overridingMembersOfThisCall(this.context, node);
          if (overrides !== undefined) {
            const building = runsWhileBuilding(node);
            // The method the call names is an instance field (`registerRoutes = () => ...`): the field is an own property of the object, set while the base is built, so a subclass method never replaces it, and a subclass field is not set yet.
            const named = memberOfFunction(declaration);
            if (named !== undefined && ts.isPropertyDeclaration(named) && !isStaticClassMember(named) && building) return undefined;
            // While an object is being built the fields of its subclasses are not set yet (they are defined after `super()` returns): only an override that is a method or accessor can answer.
            const answering = building ? overrides.filter((member) => !ts.isPropertyDeclaration(member) || isStaticClassMember(member)) : overrides;
            if (answering.length === 0) return undefined;
            markDispatched();
            // An override is proven by a `this.m()` call only while an object is being built: in a constructor or an instance field initializer `this` is the object that the `new` expression creates, so the build names the class whose method runs. Anywhere else the receiver of the call is not tied to a build.
            if (!building) return undefined;
            for (const member of answering) {
              const built = ts.isClassLike(member.parent) ? instantiationsOfClass(this.context, member.parent, member) : [];
              if (built.length === 0) continue; // the override of a class nobody builds never answers
              add(member, node);
              this.builds.set(member, built);
            }
          }
          return undefined;
        });
      }
      this.sites = index;
    }
    return this.sites.get(functionLike) ?? [];
  }

  /** The function a callee expression names by symbol (aliases, `const` bindings, `require` and module values unwrapped); undefined when the callee is a computed value. */
  private functionOfExpression(expression: ts.Expression, depth: number): ts.Node | undefined {
    const node = unwrap(expression);
    if (depth > 8) return undefined;
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return node;
    const required = isStaticRequireCall(node);
    if (required !== undefined) {
      const entry = this.moduleEntry(required.text, node.getSourceFile());
      const value = entry === undefined ? undefined : this.moduleValue(entry);
      return value === undefined ? undefined : this.functionOfExpression(value, depth + 1);
    }
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return undefined;
    const raw = this.checker.getSymbolAtLocation(ts.isIdentifier(node) ? node : node.name);
    // A local variable (a `let` or `var` holding a `require` result) that is assigned again, or a `var` declared again, names no single function, even though the alias resolves to one.
    if (raw !== undefined && ts.isIdentifier(node) && (raw.getDeclarations() ?? []).some((declaration) => ts.isVariableDeclaration(declaration) || ts.isBindingElement(declaration))) {
      const written = writtenSymbolsOf(this.context);
      if (written.writes.has(raw) || isRebound(written, raw) || redeclaredVariable(raw, node.text)) return undefined;
    }
    return raw === undefined ? undefined : this.functionOfSymbol(unwrapAliasSymbol(this.checker, raw) ?? raw, depth);
  }

  private functionOfSymbol(symbol: ts.Symbol, depth: number): ts.Node | undefined {
    if (depth > 8) return undefined;
    const declarations = symbol.getDeclarations() ?? [];
    if (declarations.length !== 1) {
      // overloads: every declaration a function or method of one name
      const implementation = declarations.find((d) => (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && d.body !== undefined);
      return declarations.every((d) => ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isMethodSignature(d)) ? implementation : undefined;
    }
    const declaration = declarations[0] as ts.Declaration;
    if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration) || ts.isFunctionExpression(declaration) || ts.isArrowFunction(declaration)) return declaration;
    if (ts.isBinaryExpression(declaration) && declaration.operatorToken.kind === ts.SyntaxKind.EqualsToken) return this.functionOfExpression(declaration.right, depth + 1);
    if (ts.isPropertyAccessExpression(declaration) && ts.isBinaryExpression(declaration.parent) && declaration.parent.left === declaration) return this.functionOfExpression(declaration.parent.right, depth + 1);
    if (writtenSymbolsOf(this.context).writes.has(symbol)) return undefined;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 || isStaticRequireCall(declaration.initializer) !== undefined)) {
      return this.functionOfExpression(declaration.initializer, depth + 1);
    }
    if (ts.isBindingElement(declaration)) return this.functionOfBinding(declaration, depth);
    if (ts.isPropertyDeclaration(declaration) && declaration.initializer !== undefined) return this.functionOfExpression(declaration.initializer, depth + 1);
    if (ts.isPropertyAssignment(declaration)) return this.functionOfExpression(declaration.initializer, depth + 1);
    if (ts.isShorthandPropertyAssignment(declaration)) return this.functionOfExpression(declaration.name, depth + 1);
    if (ts.isExportAssignment(declaration)) return this.functionOfExpression(declaration.expression, depth + 1);
    return undefined;
  }

  /** `const { name } = require("./x")` and `const { default: name } = await import("./x")`: the function the module exports under that name. */
  private functionOfBinding(element: ts.BindingElement, depth: number): ts.Node | undefined {
    const pattern = element.parent;
    const declaration = pattern.parent;
    if (!ts.isObjectBindingPattern(pattern) || element.dotDotDotToken !== undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
    if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0) return undefined;
    let loader = unwrap(declaration.initializer);
    if (ts.isAwaitExpression(loader)) loader = unwrap(loader.expression);
    const specifier = isStaticRequireCall(loader) ?? (ts.isCallExpression(loader) && loader.expression.kind === ts.SyntaxKind.ImportKeyword && loader.arguments[0] !== undefined && ts.isStringLiteralLike(loader.arguments[0]) ? loader.arguments[0] : undefined);
    const key = element.propertyName ?? element.name;
    if (specifier === undefined || !(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return undefined;
    const entry = this.moduleEntry(specifier.text, element.getSourceFile());
    const moduleSymbol = entry?.sourceFile === undefined ? undefined : this.checker.getSymbolAtLocation(entry.sourceFile);
    const exported = moduleSymbol === undefined ? undefined : this.checker.getExportsOfModule(moduleSymbol).find((candidate) => candidate.name === key.text);
    return exported === undefined ? undefined : this.functionOfSymbol(unwrapAliasSymbol(this.checker, exported) ?? exported, depth + 1);
  }
}
