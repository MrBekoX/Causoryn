import ts from "typescript";

import type { NodeKind, SnapshotEvidenceInput } from "@causoryn/domain";

import type { FrameworkLinkerId } from "./types.js";
import {
  declarationSpan,
  evidenceFor,
  type AnalysisContext,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import {
  boundedDeclarationName,
  HTTP_VERBS,
  isStaticRequireCall,
  matchCjsExportAssignment,
  unwrapAliasSymbol,
  walkPreOrder,
} from "./analyzer-primitives.js";
import {
  externalQualifiedName,
  isInternalDeclarationOrSymbol,
  isResolvedInternalNonModeledCall,
  resolveClassExpressionOwnerName,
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
  if (match === undefined) return undefined;
  return context.assembler.ensureNode({
    kind: match.kind,
    qualifiedName: match.exportName,
    relativePath: entry.relativePath,
    language: entry.language,
    location: declarationSpan(entry, parent.getSourceFile(), parent),
    bodyOwner: node,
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
    const name = ts.getNameOfDeclaration(node);
    if (name === undefined || !ts.isIdentifier(name)) return undefined;
    const owner = node.parent;
    const ownerName =
      (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner))
        ? boundedDeclarationName(owner)
        : resolveClassExpressionOwnerName(context, owner);
    const qualifiedName =
      ownerName === undefined ? name.text : `${ownerName}.${name.text}`;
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

  // Anonymous arrow/function-expression: VariableDeclaration'a veya CommonJS
  // export atamasına bağlıysa caller olarak çözümlenir.
  const parent = node.parent;
  if (parent !== undefined && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return assembler.ensureNode({
      kind: "Handler", qualifiedName: parent.name.text,
      relativePath: entry.relativePath,
      language: entry.language,
      location: declarationSpan(entry, parent.getSourceFile(), parent),
    });
  }
  return cjsExportCallerRecord(context, entry, node);
}

/**
 * `<x>.<verb>("/path", handler)` kalıbını Endpoint + ROUTES_TO'ya çevirir.
 *
 * Sprint-2 B3 genelleştirme: `framework` verilirse (Express linker'ı)
 * Endpoint `framework` özniteliği taşır ve katkı linker toplayıcısına
 * yazılır. Kalıp önceden oluşturulmuşsa ensureNode/addEdge aynı node ve
 * kenarı döndürür — kanıt birleştirilir, çift kayıt oluşmaz. Jenerik faz
 * framework'süz çağırır; Faz A davranışı bit-bit korunur.
 */
export function tryRoutePattern(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  call: ts.CallExpression,
  framework?: FrameworkLinkerId,
): boolean {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (!HTTP_VERBS.has(callee.name.text)) return false;
  if (call.arguments.length < 2) return false;
  const pathArg = call.arguments[0];
  if (pathArg === undefined || !ts.isStringLiteral(pathArg)) return false;
  if (!pathArg.text.startsWith("/")) return false;

  const assembler = context.assembler;
  const verb = callee.name.text.toUpperCase();
  const pathText = pathArg.text;
  const endpoint = assembler.ensureNode({
    kind: "Endpoint", qualifiedName: `${verb} ${pathText}`,
    relativePath: entry.relativePath,
    language: entry.language,
    attributes:
      framework === undefined
        ? { method: verb, path: pathText }
        : { method: verb, path: pathText, framework },
    location: declarationSpan(entry, sourceFile, call),
  });
  if (framework !== undefined) {
    context.framework.nodeKeys.add(endpoint.key);
  }

  const handlerArg = call.arguments[1];
  if (handlerArg === undefined) return true;
  if (!ts.isIdentifier(handlerArg) && !ts.isPropertyAccessExpression(handlerArg)) {
    assembler.addWarning(
      `Route handler not modeled: ${entry.relativePath} '${endpoint.node.qualifiedName}' (inline/anonymous handlers are listed in unsupportedConstructs)`,
    );
    return true;
  }

  const handlerSymbol = context.checker.getSymbolAtLocation(handlerArg);
  const handlerDeclaration = handlerSymbol?.getDeclarations()?.[0];
  const handlerRecord = resolveSymbolRecord(
    context,
    entry,
    handlerSymbol,
    handlerDeclaration,
  );

  /** ROUTES_TO ekler; framework linker koşusunda katkıyı toplayıcıya yazar. */
  const addRouteEdge = (to: NodeRecord, evidence: SnapshotEvidenceInput): void => {
    const record = assembler.addEdge({
      kind: "ROUTES_TO",
      from: endpoint,
      to,
      resolution: "verified",
      evidence,
    });
    if (framework !== undefined) {
      context.framework.edges.push(record);
    }
  };

  if (handlerRecord !== undefined) {
    addRouteEdge(
      handlerRecord,
      evidenceFor(
        entry,
        sourceFile,
        call,
        "route-attribute",
        `ROUTES_TO: route registration '${endpoint.node.qualifiedName}' was resolved by the TypeChecker to handler ${handlerRecord.node.qualifiedName}.`,
      ),
    );
    return true;
  }

  if (handlerSymbol !== undefined && (handlerDeclaration !== undefined)) {
    // Handler analiz setinin dışında bildirildi: açık external node.
    const externalHandler = assembler.ensureNode({
      kind: "UnknownExternal",
      qualifiedName: handlerSymbol.getName(),
    });
    addRouteEdge(
      externalHandler,
      evidenceFor(
        entry,
        sourceFile,
        call,
        "route-attribute",
        `ROUTES_TO: the handler of route registration '${endpoint.node.qualifiedName}' resolved to symbol ${externalHandler.node.qualifiedName} outside the analysis set; an explicit UnknownExternal node was used.`,
      ),
    );
    return true;
  }

  assembler.addWarning(
    `ROUTES_TO unresolved: ${entry.relativePath} '${endpoint.node.qualifiedName}' -> handler symbol not found (Endpoint node kept, no edge created)`,
  );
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
  if (registryHit !== undefined) {
    assembler.addEdge({
      kind: "CALLS",
      from: caller,
      to: registryHit,
      resolution: "verified",
      evidence: evidenceFor(
        entry,
        sourceFile,
        call,
        "semantic-symbol",
        `CALLS: call expression in ${caller.node.qualifiedName} was resolved by the TypeChecker to symbol ${registryHit.node.qualifiedName} (verified).`,
      ),
    });
    if (caller.node.kind === "Test" && registryHit.node.kind !== "Test") {
      assembler.addEdge({
        kind: "TESTS",
        from: caller,
        to: registryHit,
        resolution: "verified",
        evidence: evidenceFor(
          entry,
          sourceFile,
          call,
          "semantic-symbol",
          `TESTS: call expression in test ${caller.node.qualifiedName} was resolved by the TypeChecker to symbol ${registryHit.node.qualifiedName} (verified).`,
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
      resolution: "verified",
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
  walkPreOrder<NodeRecord | undefined>(sourceFile, undefined, (node, caller) => {
    let currentCaller = caller;

    const testCaller = context.testCallbacks.get(node);
    if (testCaller !== undefined) {
      currentCaller = testCaller;
    } else if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
      const ref = callerRecordForFunctionLike(context, entry, node);
      if (ref !== undefined) currentCaller = ref;
    } else if (
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      caller?.node.kind !== "Test"
    ) {
      const ref = callerRecordForFunctionLike(context, entry, node);
      if (ref !== undefined) currentCaller = ref;
    }

    if (ts.isCallExpression(node)) {
      tryRoutePattern(context, entry, sourceFile, node);
      if (!context.testBlockCalls.has(node) && isStaticRequireCall(node) === undefined) {
        emitCallEdge(context, entry, sourceFile, node, currentCaller);
      }
    } else if (ts.isNewExpression(node)) {
      emitCallEdge(context, entry, sourceFile, node, currentCaller);
    }

    return currentCaller;
  });
}
