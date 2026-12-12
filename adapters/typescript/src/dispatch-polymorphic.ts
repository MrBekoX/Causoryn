import ts from "typescript";

import { lazySlot, type AnalysisContext, type NodeRecord, type SourceEntry } from "./analyzer-graph.js";
import { hasModifierOfKind, walkPreOrder } from "./analyzer-primitives.js";
import {
  ancestorSymbolsOf,
  isStaticMember,
  MAX_OVERRIDE_CANDIDATES,
  memberNameOf,
  overriddenThisCall,
  subclassIndexOf,
} from "./dispatch-overrides.js";
import { resolveSymbolRecord } from "./symbol-resolution.js";

export interface DispatchAmbiguity {
  readonly candidates: readonly string[];
  readonly reason: string;
  readonly kind: "this" | "interface" | "polymorphic" | "abstract";
}

const INTERFACE_DISPATCH_REASON =
  "The call targets an interface method, which is erased at run time; the concrete implementation depends on the receiver's run-time class (CHA interface dispatch).";

const POLYMORPHIC_DISPATCH_REASON =
  "The call goes through a receiver whose static class type has subclasses or implementers declaring the same member; the run-time target can differ (CHA polymorphic dispatch).";

const ABSTRACT_DISPATCH_REASON =
  "The call targets an abstract method, which has no concrete body of its own; the run-time target is a concrete subclass implementation.";

type ConcreteCallableMember = ts.MethodDeclaration | ts.PropertyDeclaration | ts.GetAccessorDeclaration;

interface InterfaceHierarchyIndex {
  /** Concrete or abstract classes declaring `implements I` (including sub-interfaces of `I`), keyed by interface symbol. */
  readonly implementers: ReadonlyMap<ts.Symbol, readonly ts.ClassLikeDeclaration[]>;
}

function interfaceAncestorSymbolsOf(checker: ts.TypeChecker, type: ts.Type): readonly ts.Symbol[] {
  const found = new Set<ts.Symbol>();
  const pending: ts.Type[] = [type];
  const seen = new Set<ts.Type>();
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (seen.has(current) || seen.size > 256) continue;
    seen.add(current);
    const target = (current as ts.TypeReference).target ?? current;
    const sym = target.getSymbol();
    if (sym !== undefined && (sym.flags & ts.SymbolFlags.Interface) !== 0) {
      found.add(sym);
    }
    if (!target.isClassOrInterface()) continue;
    for (const base of checker.getBaseTypes(target)) {
      pending.push(base);
    }
  }
  return [...found];
}

function buildInterfaceHierarchyIndex(context: AnalysisContext): InterfaceHierarchyIndex {
  const implementers = new Map<ts.Symbol, ts.ClassLikeDeclaration[]>();
  const addImplementer = (symbol: ts.Symbol, cls: ts.ClassLikeDeclaration): void => {
    const list = implementers.get(symbol);
    if (list === undefined) implementers.set(symbol, [cls]);
    else if (!list.includes(cls)) list.push(cls);
  };
  for (const entry of context.entryByRelativePath.values()) {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined) continue;
    try {
      walkPreOrder<undefined>(sourceFile, undefined, (node) => {
        if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return undefined;
        for (const clause of node.heritageClauses ?? []) {
          if (clause.token !== ts.SyntaxKind.ImplementsKeyword) continue;
          for (const typeNode of clause.types) {
            const type = context.checker.getTypeAtLocation(typeNode);
            for (const ifaceSym of interfaceAncestorSymbolsOf(context.checker, type)) {
              addImplementer(ifaceSym, node);
            }
          }
        }
        return undefined;
      });
    } catch {
      // Keep implementers found before any per-file walk issue.
    }
  }
  return { implementers };
}

function interfaceIndexOf(context: AnalysisContext): InterfaceHierarchyIndex {
  return lazySlot(context, "interfaceIndex", () => buildInterfaceHierarchyIndex(context));
}

function extractReceiverAndMember(
  callee: ts.Expression,
): { readonly receiver: ts.Expression; readonly memberName: string } | undefined {
  let expr = callee;
  while (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) {
    expr = expr.expression;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    if (!ts.isIdentifier(expr.name)) return undefined; // PrivateIdentifier (#m) is lexically bound
    return { receiver: expr.expression, memberName: expr.name.text };
  }
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
    return { receiver: expr.expression, memberName: expr.argumentExpression.text };
  }
  return undefined;
}

function isAbstractClass(cls: ts.ClassLikeDeclaration): boolean {
  return hasModifierOfKind(cls, ts.SyntaxKind.AbstractKeyword);
}

function findInstanceMemberOnClass(
  cls: ts.ClassLikeDeclaration,
  name: string,
): ConcreteCallableMember | undefined {
  for (const member of cls.members) {
    if (memberNameOf(member) !== name || isStaticMember(member)) continue;
    if (
      ts.isMethodDeclaration(member) ||
      ts.isPropertyDeclaration(member) ||
      ts.isGetAccessorDeclaration(member)
    ) {
      return member;
    }
  }
  return undefined;
}

function resolveMemberName(
  context: AnalysisContext,
  entry: SourceEntry,
  member: ConcreteCallableMember,
): string | undefined {
  const symbol = context.checker.getSymbolAtLocation(member.name);
  const record = resolveSymbolRecord(context, entry, symbol, member);
  return record?.node.qualifiedName;
}

function interfaceDeclarationOwner(declaration: ts.Declaration | undefined): ts.InterfaceDeclaration | undefined {
  if (declaration === undefined) return undefined;
  if (ts.isInterfaceDeclaration(declaration.parent)) return declaration.parent;
  if (
    ts.isFunctionTypeNode(declaration) &&
    ts.isPropertySignature(declaration.parent) &&
    ts.isInterfaceDeclaration(declaration.parent.parent)
  ) {
    return declaration.parent.parent;
  }
  return undefined;
}

function nonNullishConstituents(checker: ts.TypeChecker, rawType: ts.Type): readonly ts.Type[] {
  const constrained = checker.getBaseConstraintOfType(rawType) ?? rawType;
  const parts = constrained.isUnion() ? constrained.types : [constrained];
  const out: ts.Type[] = [];
  for (const part of parts) {
    if ((part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0) {
      continue;
    }
    const base = checker.getBaseConstraintOfType(part) ?? part;
    if (base.isIntersection()) {
      for (const inter of base.types) out.push(inter);
    } else {
      out.push(base);
    }
  }
  return out;
}

function collectImplementerClasses(
  context: AnalysisContext,
  ifaceSymbols: readonly ts.Symbol[],
): readonly ts.ClassLikeDeclaration[] {
  const ifaceIdx = interfaceIndexOf(context);
  const subIdx = subclassIndexOf(context);
  const classes = new Set<ts.ClassLikeDeclaration>();
  for (const sym of ifaceSymbols) {
    for (const impl of ifaceIdx.implementers.get(sym) ?? []) {
      classes.add(impl);
      const implSym = impl.name === undefined ? undefined : context.checker.getSymbolAtLocation(impl.name);
      if (implSym !== undefined) {
        for (const sub of subIdx.descendants.get(implSym) ?? []) classes.add(sub);
      }
    }
  }
  return [...classes];
}

function resolveConcreteClassMember(
  context: AnalysisContext,
  entry: SourceEntry,
  cls: ts.ClassLikeDeclaration,
  memberName: string,
): string | undefined {
  const direct = findInstanceMemberOnClass(cls, memberName);
  if (direct !== undefined && !hasModifierOfKind(direct, ts.SyntaxKind.AbstractKeyword)) {
    return resolveMemberName(context, entry, direct);
  }
  for (const ancestor of ancestorSymbolsOf(context.checker, context.checker.getTypeAtLocation(cls))) {
    const decl = ancestor.getDeclarations()?.find(ts.isClassLike);
    if (decl === undefined) continue;
    const inherited = findInstanceMemberOnClass(decl, memberName);
    if (inherited !== undefined && !hasModifierOfKind(inherited, ts.SyntaxKind.AbstractKeyword)) {
      return resolveMemberName(context, entry, inherited);
    }
  }
  return undefined;
}

function collectClassOverrideNames(
  context: AnalysisContext,
  entry: SourceEntry,
  classSymbols: readonly ts.Symbol[],
  memberName: string,
): readonly string[] {
  const subIdx = subclassIndexOf(context);
  const candidateClasses = new Set<ts.ClassLikeDeclaration>();
  for (const sym of classSymbols) {
    for (const desc of subIdx.descendants.get(sym) ?? []) candidateClasses.add(desc);
    for (const impl of subIdx.implementers.get(sym) ?? []) {
      candidateClasses.add(impl);
      const implSym = impl.name === undefined ? undefined : context.checker.getSymbolAtLocation(impl.name);
      if (implSym !== undefined) {
        for (const desc of subIdx.descendants.get(implSym) ?? []) candidateClasses.add(desc);
      }
    }
  }
  const names = new Set<string>();
  for (const cls of candidateClasses) {
    const member = findInstanceMemberOnClass(cls, memberName);
    if (member === undefined || hasModifierOfKind(member, ts.SyntaxKind.AbstractKeyword)) continue;
    const qualified = resolveMemberName(context, entry, member);
    if (qualified !== undefined) names.add(qualified);
  }
  return [...names].sort();
}

/**
 * Resolves CHA dynamic dispatch ambiguity for `this.m()` and non-`this`
 * receiver method calls (`repo.save()`, `svc.run()`). Returns undefined when
 * the call is statically monomorphic (`super.m()`, `this.#m()`, `new C().m()`,
 * static calls, or concrete class methods with no overriding subclasses).
 */
export function overriddenCallDispatch(
  context: AnalysisContext,
  entry: SourceEntry,
  call: ts.CallExpression,
  target: NodeRecord,
  declaration: ts.Declaration | undefined,
  resolvedTargetSymbol: ts.Symbol | undefined,
): DispatchAmbiguity | undefined {
  const thisOverride = overriddenThisCall(context, entry, call, target);
  if (thisOverride !== undefined) {
    return { ...thisOverride, kind: "this" };
  }

  const access = extractReceiverAndMember(call.expression);
  if (access === undefined) return undefined;
  const { receiver, memberName } = access;

  if (receiver.kind === ts.SyntaxKind.SuperKeyword) return undefined;

  const isAbstractDecl =
    declaration !== undefined && hasModifierOfKind(declaration, ts.SyntaxKind.AbstractKeyword);

  if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
    if (isAbstractDecl) {
      return {
        candidates: [target.node.qualifiedName],
        reason: ABSTRACT_DISPATCH_REASON,
        kind: "abstract",
      };
    }
    return undefined;
  }

  if (declaration !== undefined && ts.isClassElement(declaration) && isStaticMember(declaration)) {
    return undefined;
  }

  // Direct instantiation `new Concrete().m()` fixes the runtime class statically.
  let unwrappedReceiver = receiver;
  while (ts.isParenthesizedExpression(unwrappedReceiver) || ts.isNonNullExpression(unwrappedReceiver)) {
    unwrappedReceiver = unwrappedReceiver.expression;
  }
  if (ts.isNewExpression(unwrappedReceiver)) return undefined;

  const receiverType = context.checker.getTypeAtLocation(receiver);
  const constituents = nonNullishConstituents(context.checker, receiverType);

  // 1) Interface dispatch (erased at runtime): ALWAYS heuristic, with concrete implementer candidates.
  const declIface =
    interfaceDeclarationOwner(declaration) ??
    resolvedTargetSymbol
      ?.getDeclarations()
      ?.map((decl) => interfaceDeclarationOwner(decl))
      .find((owner): owner is ts.InterfaceDeclaration => owner !== undefined);
  const hasClassDecl =
    (declaration !== undefined && ts.isClassLike(declaration.parent)) ||
    (resolvedTargetSymbol?.getDeclarations()?.some((decl) => ts.isClassLike(decl.parent)) ?? false);

  if (declIface !== undefined && !hasClassDecl) {
    const ifaceSymbols = new Set<ts.Symbol>();
    const declSym = context.checker.getSymbolAtLocation(declIface.name);
    if (declSym !== undefined) ifaceSymbols.add(declSym);
    for (const part of constituents) {
      const sym = part.getSymbol();
      if (sym !== undefined && (sym.flags & ts.SymbolFlags.Interface) !== 0 && (sym.flags & ts.SymbolFlags.Class) === 0) {
        ifaceSymbols.add(sym);
      }
    }
    const concreteNames = new Set<string>();
    for (const cls of collectImplementerClasses(context, [...ifaceSymbols])) {
      if (isAbstractClass(cls)) continue;
      const qualified = resolveConcreteClassMember(context, entry, cls, memberName);
      if (qualified !== undefined && qualified !== target.node.qualifiedName) {
        concreteNames.add(qualified);
      }
    }
    const sorted = [...concreteNames].sort().slice(0, MAX_OVERRIDE_CANDIDATES - 1);
    return {
      candidates: [target.node.qualifiedName, ...sorted],
      reason: INTERFACE_DISPATCH_REASON,
      kind: "interface",
    };
  }

  // 2) Non-this polymorphic class dispatch: heuristic when receiver's static class has overriding subclasses/implementers.
  const classSymbols = new Set<ts.Symbol>();
  for (const part of constituents) {
    const sym = part.getSymbol();
    if (sym !== undefined && (sym.flags & ts.SymbolFlags.Class) !== 0) {
      classSymbols.add(sym);
    }
  }
  if (classSymbols.size === 0 && declaration !== undefined && ts.isClassLike(declaration.parent) && declaration.parent.name !== undefined) {
    const ownerSym = context.checker.getSymbolAtLocation(declaration.parent.name);
    if (ownerSym !== undefined) classSymbols.add(ownerSym);
  }
  if (classSymbols.size === 0) return undefined;

  const overrides = collectClassOverrideNames(context, entry, [...classSymbols], memberName).filter(
    (name) => name !== target.node.qualifiedName,
  );

  // Also check union of multiple concrete classes declaring the same member.
  if (classSymbols.size > 1) {
    for (const sym of classSymbols) {
      const cls = sym.getDeclarations()?.find(ts.isClassLike);
      if (cls === undefined || isAbstractClass(cls)) continue;
      const qualified = resolveConcreteClassMember(context, entry, cls, memberName);
      if (qualified !== undefined && qualified !== target.node.qualifiedName && !overrides.includes(qualified)) {
        overrides.push(qualified);
      }
    }
    overrides.sort();
  }

  if (overrides.length > 0 || isAbstractDecl) {
    return {
      candidates: [target.node.qualifiedName, ...overrides.slice(0, MAX_OVERRIDE_CANDIDATES - 1)],
      reason: isAbstractDecl ? ABSTRACT_DISPATCH_REASON : POLYMORPHIC_DISPATCH_REASON,
      kind: isAbstractDecl ? "abstract" : "polymorphic",
    };
  }

  return undefined;
}

/** Evidence rationale text for a dynamic-dispatch heuristic CALLS edge. */
export function dispatchEvidenceRationale(
  callerName: string,
  targetName: string,
  dispatch: DispatchAmbiguity | undefined,
): string {
  if (dispatch?.kind === "interface") {
    return `CALLS: call expression in ${callerName} targets interface method ${targetName}, which dispatches dynamically to concrete implementations (heuristic).`;
  }
  if (dispatch?.kind === "polymorphic") {
    return `CALLS: call expression in ${callerName} resolved to ${targetName}, but subclasses override the member, so the run-time target can differ (heuristic).`;
  }
  if (dispatch?.kind === "abstract") {
    return `CALLS: call expression in ${callerName} targets abstract method ${targetName}, which dispatches to a concrete subclass (heuristic).`;
  }
  return `CALLS: this-call in ${callerName} was resolved to ${targetName}, but a subclass of the enclosing class overrides the member, so the run-time target can differ (heuristic).`;
}
