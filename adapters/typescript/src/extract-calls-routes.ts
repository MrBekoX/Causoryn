import ts from "typescript";

import type { NodeKind } from "@causoryn/domain";

import {
  declarationSpan,
  evidenceFor,
  type AnalysisContext,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import {
  HTTP_VERBS,
  isStaticRequireCall,
  ChosenChildren,
  matchCjsExportAssignment,
  unwrapAliasSymbol,
  unwrapParenthesizedExpression,
  walkPreOrder,
} from "./analyzer-primitives.js";
import { keepUnprovenRoute } from "./unproven-routes.js";
import { plannedDeclarationOf } from "./local-declarations.js";
import { builtExpressModel } from "./express-routes.js";
import { emitNamedTestHandlerEdges, testEdgeCaveat } from "./extract-tests.js";
import { dispatchEvidenceRationale, overriddenCallDispatch, type DispatchAmbiguity } from "./dispatch-polymorphic.js";
import { shouldSuppressClientRouteWarning } from "./route-client-guard.js";
import { calleeSymbolOf, isRebound, writtenSymbolsOf, type WriteSite } from "./reassigned-callees.js";
import {
  externalQualifiedName,
  isInternalDeclarationOrSymbol,
  isModeledDeclaration,
  isModuleLevelDeclaration,
  isResolvedInternalNonModeledCall,
  ownerNameOf,
  ownRelativePathOf,
  resolveInternalCallableRecord,
  resolveSymbolRecord,
} from "./symbol-resolution.js";

/* ------------------------------------------------------------------ */
/* Faz 3: CALLS + ROUTES_TO                                            */
/* ------------------------------------------------------------------ */

const MAX_UNRESOLVED_CALLEE_CHARS = 120;
const MAX_UNRESOLVED_CALLEE_DEPTH = 16;

/** CommonJS export atamasına bağlı fonksiyon/arrow ifadeleri için caller kaydı döndürür. */
function cjsExportCallerRecord(
  context: AnalysisContext,
  entry: SourceEntry,
  node: ts.Node,
): NodeRecord | undefined {
  const parent = node.parent;
  if (parent === undefined || !ts.isBinaryExpression(parent) || parent.right !== node) {
    return undefined;
  }
  const match = matchCjsExportAssignment(parent);
  if (match === undefined || !isModuleLevelDeclaration(parent)) return undefined;
  return context.assembler.ensureNode({
    kind: match.kind,
    qualifiedName: match.exportName,
    relativePath: entry.relativePath,
    language: entry.language,
    location: declarationSpan(entry, parent.getSourceFile(), parent),
    bodyOwner: node,
  });
}

/** True when `node` contains a call or `new` expression. */
function containsCall(node: ts.Node | undefined): boolean {
  if (node === undefined) return false;
  let found = false;
  walkPreOrder<undefined>(node, undefined, (child) => {
    if (found) return new ChosenChildren<undefined>([]);
    if (ts.isCallExpression(child) || ts.isNewExpression(child)) found = true;
    return undefined;
  });
  return found;
}

/**
 * The constructor node of a class: the node the calls in the constructor body belong to, and the node the calls of the
 * instance field initializers belong to (they run when the object is built, inside the constructor: ECMAScript 15.7.14
 * ClassDefinitionEvaluation, InitializeInstanceElements). A class without a written constructor has an implicit one, whose
 * span is that of its field initializers. A class that has no node (a function-local class held in a variable, an anonymous
 * class) has no constructor node.
 */
function constructorRecordOf(
  context: AnalysisContext,
  entry: SourceEntry,
  owner: ts.Node,
  constructorNode: ts.ConstructorDeclaration | ts.PropertyDeclaration,
): NodeRecord | undefined {
  if (!ts.isClassDeclaration(owner) && !ts.isClassExpression(owner)) return undefined;
  if (!isModeledDeclaration(context, owner)) return undefined;
  // The node exists to own calls: a constructor or an initializer without a call or `new` gets none.
  if (!containsCall(ts.isConstructorDeclaration(constructorNode) ? constructorNode.body : constructorNode.initializer)) return undefined;
  const ownerName = ownerNameOf(context, owner);
  if (ownerName === undefined) return undefined;
  return context.assembler.ensureNode({
    kind: "Method",
    qualifiedName: `${ownerName}.constructor`,
    relativePath: entry.relativePath,
    language: entry.language,
    location: declarationSpan(entry, constructorNode.getSourceFile(), constructorNode),
    ...(ts.isConstructorDeclaration(constructorNode) ? { bodyOwner: constructorNode } : {}),
  });
}

/** Caller NodeRecord çözer; anonymous arrow değişkene bağlıysa Handler olur. */
function callerRecordForFunctionLike(
  context: AnalysisContext,
  entry: SourceEntry,
  node: ts.Node,
): NodeRecord | undefined {
  const { assembler, registry, checker } = context;

  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    // A function-local, block-level or namespace-member function or method has a node of its own (see `local-declarations.ts`)
    // and owns the calls in its body; a member of an object literal inside a function has none, and its calls stay with the
    // enclosing caller.
    if (!isModeledDeclaration(context, node)) return undefined;
    const name = ts.getNameOfDeclaration(node);
    if (name === undefined || !(ts.isIdentifier(name) || ts.isPrivateIdentifier(name))) return undefined;
    const planned = plannedDeclarationOf(context, node);
    const ownerName = planned === undefined ? ownerNameOf(context, node.parent) : undefined;
    const qualifiedName = planned?.qualifiedName ?? (ownerName === undefined ? name.text : `${ownerName}.${name.text}`);
    const kind: NodeKind = ts.isMethodDeclaration(node) ? "Method" : "Function";
    const record = assembler.ensureNode({
      kind, qualifiedName,
      relativePath: entry.relativePath,
      language: entry.language,
      location: declarationSpan(entry, node.getSourceFile(), node),
      bodyOwner: node,
    });
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol !== undefined) registry.set(symbol, record);
    return record;
  }

  if (ts.isConstructorDeclaration(node)) return node.body === undefined ? undefined : constructorRecordOf(context, entry, node.parent, node);

  // An arrow or function expression that a class property holds runs when it is called, not when the object is built: its
  // caller is the property, a method node (the node a call `this.prop()` resolves to).
  const holder = node.parent;
  if (holder !== undefined && ts.isPropertyDeclaration(holder) && holder.initializer === node && (ts.isIdentifier(holder.name) || ts.isPrivateIdentifier(holder.name)) && isModeledDeclaration(context, holder)) {
    const ownerName = ownerNameOf(context, holder.parent);
    if (ownerName === undefined) return undefined;
    return assembler.ensureNode({
      kind: "Method",
      qualifiedName: `${ownerName}.${holder.name.text}`,
      relativePath: entry.relativePath,
      language: entry.language,
      location: declarationSpan(entry, holder.getSourceFile(), holder),
    });
  }

  // Anonymous arrow/function-expression: VariableDeclaration'a veya CommonJS
  // export atamasına bağlıysa caller olarak çözümlenir.
  const parent = node.parent;
  if (parent !== undefined && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    if (!isModeledDeclaration(context, parent)) return undefined;
    return assembler.ensureNode({
      kind: "Handler", qualifiedName: parent.name.text,
      relativePath: entry.relativePath,
      language: entry.language,
      location: declarationSpan(entry, parent.getSourceFile(), parent),
    });
  }
  return cjsExportCallerRecord(context, entry, node);
}

/** True when the receiver's type is a plain class declared in the analysis set (a router class of the application itself); an interface, a type of a library, an HTTP client or a cache is not. */
function hasInRequestClassType(context: AnalysisContext, receiver: ts.Expression): boolean {
  const type = context.checker.getTypeAtLocation(receiver);
  const symbol = type.getSymbol();
  if (symbol === undefined || (symbol.flags & ts.SymbolFlags.Class) === 0 || (symbol.flags & ts.SymbolFlags.Interface) !== 0) return false;
  const declarations = symbol.getDeclarations() ?? [];
  return declarations.length > 0 && declarations.every((declaration) => ts.isClassDeclaration(declaration) && ownRelativePathOf(context, declaration) !== undefined);
}

/** True when the argument is a function: a function expression, an arrow function, or a name whose type has a call signature. */
function isFunctionValued(context: AnalysisContext, argument: ts.Expression): boolean {
  if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) return true;
  const type = context.checker.getTypeAtLocation(argument);
  return (type.flags & ts.TypeFlags.Any) === 0 && type.getCallSignatures().length > 0;
}

const GENERIC_ROUTE_REASON =
  "The receiver is not proven to be an Express application or router, or a Next.js route file: `<receiver>.<verb>(path, handler)` on a class of the application is read as a route registration by its shape only (an HTTP client, a cache or a mock library has the same shape).";

/**
 * `<x>.<verb>("/path", handler)` on a receiver that the Express and Next.js linkers did not prove to be a server. Such a call
 * is no route fact: an `axios.get(url, config)` client request, a `cache.get(path, fallback)`, an msw `http.get(path,
 * resolver)` interceptor, a Fastify or Hono instance (no framework rule of this adapter registers their routes, and a
 * plugin's prefix is set where the plugin is registered) have the same shape. The one exception is the framework-agnostic
 * router class of the application itself (`class Router { post(path, handler) }` of the analysis set, the shape of
 * `examples/fixture-ts-orders`): the receiver's type is a plain class declared in the analysis set and the handler argument is
 * a function; the ROUTES_TO edge is then `heuristic`. Any other receiver (an interface, a library type, an untyped parameter)
 * gives no Endpoint, and the call is counted in a warning.
 */
export function tryRoutePattern(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  call: ts.CallExpression,
): boolean {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (!HTTP_VERBS.has(callee.name.text)) return false;
  if (call.arguments.length < 2) return false;
  const pathArg = call.arguments[0];
  if (pathArg === undefined || !ts.isStringLiteral(pathArg)) return false;
  if (!pathArg.text.startsWith("/")) return false;
  if (builtExpressModel(context)?.handledCalls.has(call) === true) return false; // an Express registration: the Express phase decided

  const assembler = context.assembler;
  const handlerArg = call.arguments[1];
  if (handlerArg === undefined || !isFunctionValued(context, handlerArg) || !hasInRequestClassType(context, callee.expression)) {
    const kept = keepUnprovenRoute(context, entry, sourceFile, call, callee.name.text.toUpperCase(), pathArg.text, handlerArg);
    if (!shouldSuppressClientRouteWarning(context, callee.expression, call.arguments.slice(1))) {
      assembler.addWarning(
        `Route registration not modeled: ${entry.relativePath} '${callee.expression.getText(sourceFile)}.${callee.name.text}("${pathArg.text}", ...)' (the receiver is not proven to be an Express application or router and is not a class of the analysis set, or the handler is not a function; no Endpoint created${kept ? "; kept as an unproven registration site on the File node" : ""})`,
      );
    }
    return true;
  }

  const verb = callee.name.text.toUpperCase();
  const pathText = pathArg.text;
  const endpoint = assembler.ensureNode({
    kind: "Endpoint", qualifiedName: `${verb} ${pathText}`,
    relativePath: entry.relativePath,
    language: entry.language,
    attributes: { method: verb, path: pathText },
    location: declarationSpan(entry, sourceFile, call),
  });

  if (!ts.isIdentifier(handlerArg) && !ts.isPropertyAccessExpression(handlerArg)) {
    assembler.addWarning(
      `Route handler not modeled: ${entry.relativePath} '${endpoint.node.qualifiedName}' (inline/anonymous handlers are listed in unsupportedConstructs)`,
    );
    return true;
  }

  const handlerSymbol = context.checker.getSymbolAtLocation(handlerArg);
  const handlerDeclaration = handlerSymbol?.getDeclarations()?.[0];
  const handlerRecord = resolveSymbolRecord(context, entry, handlerSymbol, handlerDeclaration);
  const target =
    handlerRecord ??
    (handlerSymbol !== undefined && handlerDeclaration !== undefined
      ? assembler.ensureNode({ kind: "UnknownExternal", qualifiedName: handlerSymbol.getName() })
      : undefined);
  if (target === undefined) {
    assembler.addWarning(
      `ROUTES_TO unresolved: ${entry.relativePath} '${endpoint.node.qualifiedName}' -> handler symbol not found (Endpoint node kept, no edge created)`,
    );
    return true;
  }
  assembler.addEdge({
    kind: "ROUTES_TO",
    from: endpoint,
    to: target,
    resolution: "heuristic",
    evidence: evidenceFor(
      entry,
      sourceFile,
      call,
      "route-attribute",
      `ROUTES_TO: route registration '${endpoint.node.qualifiedName}' on a receiver that is not proven to be a server resolves to handler ${target.node.qualifiedName} (heuristic).`,
    ),
    ambiguity: { candidates: [target.node.qualifiedName], reason: GENERIC_ROUTE_REASON },
  });
  return true;
}

function formatUnresolvedCalleeExpr(
  expr: ts.Expression,
  sourceFile: ts.SourceFile,
  depth: number,
): string {
  if (depth >= MAX_UNRESOLVED_CALLEE_DEPTH) {
    return expr.getText(sourceFile).trim();
  }
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    return formatUnresolvedCalleeExpr(expr.expression, sourceFile, depth + 1);
  }
  if (ts.isCallExpression(expr)) {
    return `${formatUnresolvedCalleeExpr(expr.expression, sourceFile, depth + 1)}()`;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const receiver = formatUnresolvedCalleeExpr(expr.expression, sourceFile, depth + 1);
    return `${receiver}.${expr.name.text}`;
  }
  if (ts.isElementAccessExpression(expr)) {
    const receiver = formatUnresolvedCalleeExpr(expr.expression, sourceFile, depth + 1);
    return `${receiver}[]`;
  }
  return expr.getText(sourceFile).trim();
}

function formatUnresolvedCalleeText(
  expr: ts.Expression,
  sourceFile: ts.SourceFile,
): string {
  const raw = formatUnresolvedCalleeExpr(expr, sourceFile, 0);
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "<unresolved-call>";
  return collapsed.length > MAX_UNRESOLVED_CALLEE_CHARS
    ? collapsed.slice(0, MAX_UNRESOLVED_CALLEE_CHARS)
    : collapsed;
}

/** True when every declaration of `symbol` is inside the analysis set but is not a declaration of the module scope (no node). */
function hasOnlyUnmodeledDeclarations(context: AnalysisContext, symbol: ts.Symbol): boolean {
  const declarations = symbol.getDeclarations() ?? [];
  return declarations.length > 0 && declarations.every((declaration) => ownRelativePathOf(context, declaration) !== undefined && !isModeledDeclaration(context, declaration));
}

const REBOUND_REASON =
  "The called binding is assigned again in the analysis set; the function it holds at call time is not determined statically (the type checker follows its declared type).";

/** The candidates of a call whose callee binding is assigned again, or undefined when the binding is assigned once. */
function reboundCallee(
  context: AnalysisContext,
  entry: SourceEntry,
  call: ts.CallExpression,
): { readonly candidates: readonly string[]; readonly reason: string } | undefined {
  const symbol = calleeSymbolOf(context.checker, call.expression);
  if (symbol === undefined) return undefined;
  const written = writtenSymbolsOf(context);
  if (!isRebound(written, symbol)) return undefined;
  const sites: readonly WriteSite[] = written.writes.get(symbol) ?? [];
  const candidates: string[] = [];
  for (const site of sites) {
    const value = site.value;
    if (value === undefined || candidates.length >= 8) continue;
    if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) continue;
    const valueSymbol = unwrapAliasSymbol(context.checker, context.checker.getSymbolAtLocation(value));
    const record = resolveSymbolRecord(context, entry, valueSymbol, valueSymbol?.getDeclarations()?.[0]);
    if (record !== undefined) candidates.push(record.node.qualifiedName);
  }
  return { candidates, reason: REBOUND_REASON };
}

/** Çağrı/new ifadesini CALLS kenarına çevirir; uydurma hedef üretmez. */
function emitCallEdge(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  call: ts.CallExpression | ts.NewExpression,
  caller: NodeRecord | undefined,
): void {
  if (caller === undefined) return; // modül üstü çağrılar bu dilimde modellenmez

  const assembler = context.assembler;
  const checker = context.checker;
  // Denetim bulgusu düzeltmesi (instantiation): `new X()` için çözümlenen
  // imza ctor üyesine/iç yapısına işaret eder; instantiation'ın modellediği
  // hedef sınıfın KENDİSİ olduğundan sembol doğrudan ifadeden alınır.
  // Import alias'ı resolveSymbolRecord içinde hedef sembole çevrilir.
  const isNew = ts.isNewExpression(call);
  const signature = isNew ? undefined : checker.getResolvedSignature(call);
  const declaration = signature?.declaration;
  const signatureSymbol =
    declaration !== undefined
      ? checker.getSymbolAtLocation(ts.getNameOfDeclaration(declaration) ?? declaration)
      : undefined;
  const targetSymbol = isNew
    ? checker.getSymbolAtLocation(call.expression)
    : (signatureSymbol ?? checker.getSymbolAtLocation(call.expression));
  const resolvedTargetSymbol = unwrapAliasSymbol(checker, targetSymbol);

  const registryHit =
    resolveSymbolRecord(
      context,
      entry,
      targetSymbol ?? undefined,
      declaration ?? undefined,
    ) ??
    (!isNew && declaration !== undefined
      ? resolveInternalCallableRecord(context, resolvedTargetSymbol, caller)
      : undefined);
  // A call through a binding that the program assigns again runs the function the binding holds at call time, which the
  // type checker (it follows the declared type) does not know: such a call is only a candidate.
  const rebinding = isNew ? undefined : reboundCallee(context, entry, call);
  // A call from a test that the run replaces (mocked module, spied function) or never executes (skipped, excluded by `.only`) is only a candidate.
  const caveat = registryHit !== undefined && caller.node.kind === "Test" ? testEdgeCaveat(context, caller, entry.relativePath, registryHit) : undefined;
  // Dynamic dispatch (this.m(), interface calls, non-this overridden class methods, abstract calls): the static target is only one candidate.
  const dispatch: DispatchAmbiguity | undefined =
    registryHit === undefined || isNew
      ? undefined
      : overriddenCallDispatch(context, entry, call, registryHit, declaration, resolvedTargetSymbol);
  const callResolution = rebinding === undefined && caveat === undefined && dispatch === undefined ? "verified" : "heuristic";
  const ambiguityOf = (target: NodeRecord): { readonly candidates: readonly string[]; readonly reason: string } | undefined =>
    rebinding !== undefined
      ? { candidates: [...new Set([target.node.qualifiedName, ...rebinding.candidates])], reason: rebinding.reason }
      : caveat !== undefined
        ? { candidates: [target.node.qualifiedName], reason: caveat }
        : dispatch === undefined
          ? undefined
          : { candidates: dispatch.candidates, reason: dispatch.reason };
  if (registryHit !== undefined) {
    const ambiguity = ambiguityOf(registryHit);
    assembler.addEdge({
      kind: "CALLS",
      from: caller,
      to: registryHit,
      resolution: callResolution,
      ...(ambiguity === undefined ? {} : { ambiguity }),
      evidence: evidenceFor(
        entry,
        sourceFile,
        call,
        "semantic-symbol",
        callResolution === "verified"
          ? `CALLS: call expression in ${caller.node.qualifiedName} was resolved by the TypeChecker to symbol ${registryHit.node.qualifiedName} (verified).`
          : rebinding !== undefined
            ? `CALLS: call expression in ${caller.node.qualifiedName} goes through a binding that is assigned again; the TypeChecker resolved it to ${registryHit.node.qualifiedName} by its declared type only (heuristic).`
            : caveat === undefined
              ? dispatchEvidenceRationale(caller.node.qualifiedName, registryHit.node.qualifiedName, dispatch)
              : `CALLS: call expression in ${caller.node.qualifiedName} was resolved to ${registryHit.node.qualifiedName}, but the test does not run that code as written (heuristic).`,
      ),
    });
    if (caller.node.kind === "Test" && registryHit.node.kind !== "Test") {
      assembler.addEdge({
        kind: "TESTS",
        from: caller,
        to: registryHit,
        resolution: callResolution,
        ...(ambiguity === undefined ? {} : { ambiguity }),
        evidence: evidenceFor(
          entry,
          sourceFile,
          call,
          "semantic-symbol",
          callResolution === "verified"
            ? `TESTS: call expression in test ${caller.node.qualifiedName} was resolved by the TypeChecker to symbol ${registryHit.node.qualifiedName} (verified).`
            : `TESTS: call expression in test ${caller.node.qualifiedName} was resolved to ${registryHit.node.qualifiedName}, but the test does not run that code as written (heuristic).`,
        ),
      });
    }
    return;
  }

  if (
    resolvedTargetSymbol !== undefined &&
    (resolvedTargetSymbol.flags & ts.SymbolFlags.Alias) === 0 &&
    (resolvedTargetSymbol.getDeclarations()?.length ?? 0) > 0 &&
    !isInternalDeclarationOrSymbol(context, resolvedTargetSymbol, declaration)
  ) {
    // Analiz setinin dışında bildirilen sembol (lib/node_modules): açık
    // UnknownExternal node + checker dayanaklı verified kenar.
    const externalDecl =
      signatureSymbol !== undefined
        ? declaration
        : resolvedTargetSymbol.getDeclarations()?.[0];
    const externalName = externalQualifiedName(resolvedTargetSymbol, externalDecl);
    const externalNode = assembler.ensureNode({
      kind: "UnknownExternal",
      qualifiedName: externalName,
    });
    assembler.addEdge({
      kind: "CALLS",
      from: caller,
      to: externalNode,
      resolution: callResolution,
      ...(rebinding === undefined ? {} : { ambiguity: { candidates: [...new Set([externalNode.node.qualifiedName, ...rebinding.candidates])], reason: rebinding.reason } }),
      evidence: evidenceFor(
        entry,
        sourceFile,
        call,
        "semantic-symbol",
        `CALLS: call in ${caller.node.qualifiedName} resolved to symbol ${externalNode.node.qualifiedName} outside the analysis set; the external source is represented as an explicit UnknownExternal node.`,
      ),
    });
    return;
  }

  // TypeChecker tarafından kesin olarak çözümlenmiş ancak üst düzey düğüm
  // olarak modellenmeyen yerel çağrılar (callback parametreleri, test-içi
  // kapanışlar, anonim nesne değişmezleri, IIFE): sahte UnknownExternal
  // (unresolved) üretmez.
  if (
    !isNew &&
    declaration !== undefined &&
    isResolvedInternalNonModeledCall(context, resolvedTargetSymbol, declaration)
  ) {
    return;
  }

  // `new Local()` of a class that has no node (function-local, block-level or namespace member): the target exists but the
  // graph does not hold it; no edge is invented to a same-named class.
  if (isNew && resolvedTargetSymbol !== undefined && hasOnlyUnmodeledDeclarations(context, resolvedTargetSymbol)) return;

  // Hiç çözümlenemedi: uydurma sembol YOK; açık UnknownExternal + unresolved.
  const callText = formatUnresolvedCalleeText(call.expression, sourceFile);
  const unresolvedNode = assembler.ensureNode({
    kind: "UnknownExternal",
    qualifiedName: callText,
  });
  assembler.addEdge({
    kind: "CALLS",
    from: caller,
    to: unresolvedNode,
    resolution: "unresolved",
    evidence: evidenceFor(
      entry,
      sourceFile,
      call,
      "ast-span",
      `CALLS: call '${callText}' in ${caller.node.qualifiedName} could not be resolved; marked unresolved on an explicit UnknownExternal node instead of inventing a target.`,
    ),
  });
  assembler.addWarning(
    `CALLS unresolved: ${entry.relativePath} '${callText}' (unresolved, UnknownExternal node created)`,
  );
}

export function extractCallsAndRoutes(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
): void {
  // Pre-order walk on an explicit stack (expression chains may nest deeper
  // than the call stack); each node hands its caller on to its children.
  // The caller outside each class: a decorator expression runs when the class is defined, in the scope that holds the class
  // (module scope for a top-level class), not when the decorated member runs (TypeScript 5 decorators, ECMAScript decorators
  // proposal: decorators are evaluated during ClassDefinitionEvaluation).
  const callerOutsideClass = new Map<ts.Node, readonly NodeRecord[]>();
  walkPreOrder<readonly NodeRecord[]>(sourceFile, [], (node, callers) => {
    let currentCallers = callers;

    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) callerOutsideClass.set(node, callers);
    if (ts.isDecorator(node)) {
      for (let owner: ts.Node | undefined = node.parent; owner !== undefined; owner = owner.parent) {
        if (ts.isClassDeclaration(owner) || ts.isClassExpression(owner)) {
          currentCallers = callerOutsideClass.get(owner) ?? [];
          break;
        }
      }
    }

    // Field initializers and static blocks: an instance field runs when the object is built (inside the constructor); a static
    // field or block runs when the class is defined, like a decorator.
    if (ts.isClassStaticBlockDeclaration(node)) currentCallers = callerOutsideClass.get(node.parent) ?? [];
    else if (ts.isPropertyDeclaration(node) && node.initializer !== undefined && (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent))) {
      const initializer = unwrapParenthesizedExpression(node.initializer);
      const functionValued = initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
      const isStatic = node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) === true;
      if (isStatic) currentCallers = functionValued ? callers : (callerOutsideClass.get(node.parent) ?? []);
      else if (!functionValued) {
        const ctor = constructorRecordOf(context, entry, node.parent, node);
        currentCallers = ctor === undefined ? [] : [ctor];
      }
    }

    const testCallers = context.testCallbacks.get(node);
    if (testCallers !== undefined) {
      currentCallers = testCallers;
    } else if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)) {
      const ref = callerRecordForFunctionLike(context, entry, node);
      if (ref !== undefined) currentCallers = [ref];
    } else if (
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      !callers.some((candidate) => candidate.node.kind === "Test")
    ) {
      const ref = callerRecordForFunctionLike(context, entry, node);
      if (ref !== undefined) currentCallers = [ref];
    }

    if (ts.isCallExpression(node)) {
      tryRoutePattern(context, entry, sourceFile, node);
      if (context.testBlockCalls.has(node)) {
        emitNamedTestHandlerEdges(context, entry, sourceFile, node);
      } else if (isStaticRequireCall(node) === undefined) {
        for (const active of currentCallers) emitCallEdge(context, entry, sourceFile, node, active);
      }
    } else if (ts.isNewExpression(node)) {
      for (const active of currentCallers) emitCallEdge(context, entry, sourceFile, node, active);
    }

    return currentCallers;
  });
}
