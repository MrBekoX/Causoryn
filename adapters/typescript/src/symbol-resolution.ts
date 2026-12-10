import ts from "typescript";

import type { NodeKind } from "@causoryn/domain";

import {
  declarationSpan,
  lazySlot,
  type AnalysisContext,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import { isModuleLevelDeclaration, plannedDeclarationOf } from "./local-declarations.js";
import {
  boundedDeclarationName,
  boundNameOf,
  canonicalPath,
  walkPreOrder,
  extractDeclarationNameText,
  inferCjsExportNodeKind,
  unwrapParenthesizedExpression,
} from "./analyzer-primitives.js";

/** Bildirimi analiz seti içindeyse relativePath döner. */
export function ownRelativePathOf(
  context: AnalysisContext,
  declaration: ts.Declaration,
): string | undefined {
  return context.entries.get(canonicalPath(declaration.getSourceFile().fileName))
    ?.relativePath;
}

/**
 * A method of an anonymous class expression (a mixin returned by a function) has no class name to qualify it, so its node is
 * keyed by the bare method name. It is a node of the graph only while that bare name is not shared by another method of an
 * anonymous class or object literal of the same file; with two of them the key would stand for both declarations.
 */
function isUniqueAnonymousMember(context: AnalysisContext, declaration: ts.Node): boolean {
  if (!ts.isMethodDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return false;
  const owner = declaration.parent;
  if (!ts.isClassExpression(owner) || owner.name !== undefined) return false;
  const sourceFile = declaration.getSourceFile();
  const perFile = lazySlot(context, "anonymousMethods", () => new Map<ts.SourceFile, Map<string, number>>());
  let counts = perFile.get(sourceFile);
  if (counts === undefined) {
    counts = new Map<string, number>();
    walkPreOrder<undefined>(sourceFile, undefined, (node) => {
      if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && (ts.isObjectLiteralExpression(node.parent) || (ts.isClassExpression(node.parent) && node.parent.name === undefined))) {
        counts?.set(node.name.text, (counts.get(node.name.text) ?? 0) + 1);
      }
      return undefined;
    });
    perFile.set(sourceFile, counts);
  }
  return counts.get(declaration.name.text) === 1;
}

/** The bare name of an object-literal member that is a function: a method, an accessor, or a property assigned a function or arrow expression; undefined for anything else. */
function objectLiteralMemberName(node: ts.Node): string | undefined {
  let member: ts.Node = node;
  if ((ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && ts.isPropertyAssignment(node.parent) && node.parent.initializer === node) member = node.parent;
  if (!ts.isObjectLiteralExpression(member.parent)) return undefined;
  if (!ts.isMethodDeclaration(member) && !ts.isGetAccessorDeclaration(member) && !ts.isSetAccessorDeclaration(member) && !(ts.isPropertyAssignment(member) && (ts.isFunctionExpression(member.initializer) || ts.isArrowFunction(member.initializer)))) return undefined;
  const name = member.name;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

/**
 * A member of an object literal is keyed by its bare name (the literal has no name of its own). Two members of one file that
 * share the bare name (`users.init`, `orders.init`) would be one node that stands for both declarations, so a call to either
 * would become a `verified` edge to the pair. Such a member gets no node and no `verified` edge.
 */
function isSharedObjectLiteralMember(context: AnalysisContext, declaration: ts.Node): boolean {
  const name = objectLiteralMemberName(declaration);
  if (name === undefined) return false;
  const sourceFile = declaration.getSourceFile();
  const perFile = lazySlot(context, "objectLiteralMembers", () => new Map<ts.SourceFile, Map<string, number>>());
  let counts = perFile.get(sourceFile);
  if (counts === undefined) {
    const found = new Map<string, number>();
    walkPreOrder<undefined>(sourceFile, undefined, (node) => {
      if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isPropertyAssignment(node)) {
        const own = objectLiteralMemberName(node);
        if (own !== undefined) found.set(own, (found.get(own) ?? 0) + 1);
      }
      return undefined;
    });
    counts = found;
    perFile.set(sourceFile, counts);
  }
  return (counts.get(name) ?? 0) > 1;
}

export { isModuleLevelDeclaration };

/** True when `declaration` is a node of the graph: a module-level declaration, a planned local or namespace declaration (see `local-declarations.ts`), or the unique method of an anonymous class expression. */
export function isModeledDeclaration(context: AnalysisContext, declaration: ts.Node): boolean {
  if (isModuleLevelDeclaration(declaration)) return !isSharedObjectLiteralMember(context, declaration);
  return plannedDeclarationOf(context, declaration) !== undefined || isUniqueAnonymousMember(context, declaration);
}

/** The name of the owner (class, interface or class expression) of a member: the planned name of a local owner, the name of a registered class expression, else its bounded declared name. */
export function ownerNameOf(context: AnalysisContext, owner: ts.Node): string | undefined {
  const planned = plannedDeclarationOf(context, owner);
  if (planned !== undefined) return planned.qualifiedName;
  if (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) return boundedDeclarationName(owner);
  return resolveClassExpressionOwnerName(context, owner);
}

/** HIGH-2: Sembol veya bildirimi analiz setindeki dahili bir dosyaya aitse true döner (UnknownExternal sınıflandırmasını önler). */
export function isInternalDeclarationOrSymbol(
  context: AnalysisContext,
  symbol: ts.Symbol,
  declaration: ts.Declaration | undefined,
): boolean {
  if (declaration !== undefined && ownRelativePathOf(context, declaration) !== undefined) {
    return true;
  }
  const decls = symbol.getDeclarations();
  if (decls !== undefined) {
    for (const decl of decls) {
      if (ownRelativePathOf(context, decl) !== undefined) return true;
    }
  }
  return false;
}

export function resolveClassExpressionOwnerName(
  context: AnalysisContext,
  owner: ts.Node,
): string | undefined {
  if (!ts.isClassExpression(owner)) return undefined;
  return context.declarationNodes.get(owner)?.node.qualifiedName ?? boundedDeclarationName(owner);
}

function inferNodeKind(declaration: ts.Declaration): NodeKind | undefined {
  if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) return "Class";
  if (ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration)) return ts.isInterfaceDeclaration(declaration) ? "Interface" : "Type";
  if (ts.isFunctionDeclaration(declaration)) return "Function";
  if (ts.isFunctionExpression(declaration) || ts.isArrowFunction(declaration)) return inferCjsExportNodeKind(declaration);
  if (
    ts.isMethodDeclaration(declaration) ||
    ts.isMethodSignature(declaration) ||
    ts.isConstructorDeclaration(declaration)
  ) {
    return "Method";
  }
  return undefined;
}

/** Registry boşlukları için bildirimden node türetir (kurucu vb.). */
function deriveNodeRecord(
  context: AnalysisContext,
  declaration: ts.Declaration,
): NodeRecord | undefined {
  const { assembler } = context;
  let kind: NodeKind | undefined;
  let qualifiedName: string | undefined;

  // A declaration that is neither module-level nor planned (a local value binding, a member of an object literal) has no node.
  if (!isModeledDeclaration(context, declaration)) return undefined;

  const planned = plannedDeclarationOf(context, declaration);
  if (planned !== undefined) {
    kind = planned.kind;
    qualifiedName = planned.qualifiedName;
  } else if (ts.isConstructorDeclaration(declaration)) {
    const owner = declaration.parent;
    const ownerName = ts.isClassDeclaration(owner) ? boundedDeclarationName(owner) : undefined;
    if (ownerName === undefined) return undefined;
    kind = "Method";
    qualifiedName = `${ownerName}.constructor`;
  } else {
    const ownName = extractDeclarationNameText(declaration);
    if (ownName === undefined) return undefined;
    const owner = declaration.parent;
    const ownerName =
      (ts.isClassDeclaration(owner) ||
        ts.isInterfaceDeclaration(owner))
        ? boundedDeclarationName(owner)
        : undefined;
    qualifiedName = ownerName === undefined ? ownName : `${ownerName}.${ownName}`;
    kind = inferNodeKind(declaration);
  }

  // Denetim bulgusu düzeltmesi: türetilen node kimliği bildirimin KENDİ
  // dosyasına aittir; çağıran dosyaya değil. Aksi halde aynı sembol için
  // çağıran dosya başına çoğaltma node'ları doğar. Guard (resolveSymbolRecord
  // içindeki ownRelativePathOf denetimi) set-dışı bildirimi buraya sokmaz.
  const declarationEntry = context.entries.get(
    canonicalPath(declaration.getSourceFile().fileName),
  );
  if (
    kind === undefined ||
    qualifiedName === undefined ||
    declarationEntry === undefined
  ) {
    return undefined;
  }
  return assembler.ensureNode({
    kind, qualifiedName,
    relativePath: declarationEntry.relativePath,
    language: declarationEntry.language,
    location: declarationSpan(declarationEntry, declaration.getSourceFile(), declaration),
    bodyOwner: declaration,
  });
}

/**
 * Sembolü node kaydına çözer: 0) import/namespace alias'ı hedef sembole
 * çevrilir (çağrı yerindeki sembol import specifier sembolüdür; registry
 * bildirim sembolüyle tuşlanır — alias çözümü olmadan analiz setindeki
 * sınıf/fonksiyon hedefleri UnknownExternal'a düşer), 1) registry,
 * 2) analiz seti içinde bildirim (registry boşluğu kapanır), 3) undefined
 * (dış/bilinmeyen).
 */
export function resolveSymbolRecord(
  context: AnalysisContext,
  entry: SourceEntry,
  symbol: ts.Symbol | undefined,
  declaration: ts.Declaration | undefined,
): NodeRecord | undefined {
  const { registry, checker } = context;

  if (
    symbol !== undefined &&
    (symbol.flags & ts.SymbolFlags.Alias) !== 0
  ) {
    const aliased = checker.getAliasedSymbol(symbol);
    if (aliased !== undefined && aliased !== symbol) {
      return resolveSymbolRecord(
        context,
        entry,
        aliased,
        aliased.getDeclarations()?.[0],
      );
    }
  }

  if (symbol !== undefined) {
    const hit = registry.get(symbol);
    if (hit !== undefined) return hit;
  }

  if (declaration !== undefined && ownRelativePathOf(context, declaration) !== undefined) {
    const derived = deriveNodeRecord(context, declaration);
    if (derived !== undefined) {
      if (symbol !== undefined) registry.set(symbol, derived);
      return derived;
    }
  }
  return undefined;
}

export function resolveInternalCallableRecord(
  context: AnalysisContext,
  symbol: ts.Symbol | undefined,
  caller: NodeRecord,
): NodeRecord | undefined {
  if (symbol === undefined || (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    return undefined;
  }
  const decl = symbol.getDeclarations()?.[0];
  if (decl === undefined) return undefined;
  const declEntry = context.entries.get(
    canonicalPath(decl.getSourceFile().fileName),
  );
  if (declEntry === undefined) return undefined;
  if (!isModeledDeclaration(context, decl)) return undefined;

  if (
    (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) &&
    (ts.isIdentifier(decl.name) || ts.isPrivateIdentifier(decl.name))
  ) {
    const owner = decl.parent;
    const ownerName = ownerNameOf(context, owner);
    if (ownerName !== undefined) {
      const record = context.assembler.ensureNode({
        kind: "Method",
        qualifiedName: `${ownerName}.${decl.name.text}`,
        relativePath: declEntry.relativePath,
        language: declEntry.language,
        location: declarationSpan(declEntry, decl.getSourceFile(), decl),
        bodyOwner: decl,
      });
      context.registry.set(symbol, record);
      return record;
    }
  }

  if (
    caller.node.kind !== "Test" &&
    ts.isVariableDeclaration(decl) &&
    ts.isIdentifier(decl.name)
  ) {
    const init = unwrapParenthesizedExpression(decl.initializer);
    if (
      init !== undefined &&
      (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
    ) {
      const record = context.assembler.ensureNode({
        kind: "Handler",
        qualifiedName: decl.name.text,
        relativePath: declEntry.relativePath,
        language: declEntry.language,
        location: declarationSpan(declEntry, decl.getSourceFile(), decl),
      });
      context.registry.set(symbol, record);
      return record;
    }
  }

  return undefined;
}

export function isResolvedInternalNonModeledCall(
  context: AnalysisContext,
  resolvedTargetSymbol: ts.Symbol | undefined,
  declaration: ts.Declaration,
): boolean {
  if (
    resolvedTargetSymbol !== undefined &&
    (resolvedTargetSymbol.flags & ts.SymbolFlags.Alias) === 0 &&
    isInternalDeclarationOrSymbol(context, resolvedTargetSymbol, declaration)
  ) {
    return true;
  }
  return (
    (ts.isArrowFunction(declaration) || ts.isFunctionExpression(declaration)) &&
    ownRelativePathOf(context, declaration) !== undefined
  );
}

export function externalQualifiedName(
  symbol: ts.Symbol,
  declaration: ts.Declaration | undefined,
): string {
  const owner = declaration?.parent;
  if (
    owner !== undefined &&
    (ts.isClassDeclaration(owner) ||
      ts.isInterfaceDeclaration(owner) ||
      ts.isClassExpression(owner)) &&
    owner.name !== undefined
  ) {
    return `${boundNameOf(owner, owner.name.text)}.${boundNameOf(symbol, symbol.getName())}`;
  }
  return boundNameOf(symbol, symbol.getName());
}
