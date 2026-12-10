import ts from "typescript";

import type { NodeKind } from "@causoryn/domain";

import { lazySlot, type AnalysisContext } from "./analyzer-graph.js";
import { boundName, matchCjsExportAssignment, walkPreOrder } from "./analyzer-primitives.js";

/**
 * Declarations outside the module scope. A function declaration, a class declaration (with its methods), a named class
 * expression and an interface that sit in a function body, a block or a namespace are bindings of their own (ECMA-262 9.1
 * Environment Records, 15.7 ClassDeclaration; TypeScript namespaces), different from a module-level declaration of the same
 * name. Each gets a node of its own, keyed so that it never shares the key of a module-level declaration or of another local
 * one. Local value bindings (a parameter, a binding element, a `const`/`let`/`var` that is not a top-level statement, and the
 * arrow or function expression it holds) get no node.
 *
 * The name of such a node, in this order:
 * 1. its bare name, when no module-level declaration of the file and no other local declaration has that bare name;
 * 2. else the scope chain of the named scopes around it (`run.helper`, `N.Svc`, `make.Widget.render`);
 * 3. else, when two declarations share the chain (two `helper` in two anonymous callbacks), `@<line>:<column>.` is put in
 *    front of the chain. The last segment is always the declared name.
 */

/** The syntax kinds a declaration may sit under and still be a declaration of the module scope. */
const MODULE_LEVEL_CONTAINERS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.SourceFile,
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.VariableDeclarationList,
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.SatisfiesExpression,
  ts.SyntaxKind.ExportAssignment,
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.BinaryExpression,
]);

/** True when `declaration` is a declaration of the module scope; false for a function-local, block-level or namespace-member declaration. */
export function isModuleLevelDeclaration(declaration: ts.Node): boolean {
  for (let node: ts.Node | undefined = declaration.parent; node !== undefined; node = node.parent) {
    if (!MODULE_LEVEL_CONTAINERS.has(node.kind)) return false;
  }
  return true;
}

export type LocalUnit = ts.FunctionDeclaration | ts.ClassDeclaration | ts.InterfaceDeclaration | ts.ClassExpression;

export interface PlannedDeclaration {
  readonly declaration: ts.Declaration;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  /** The planned class or interface a member belongs to. */
  readonly owner: PlannedDeclaration | undefined;
  /** True when the declaration gets its node in the declaration phase (a constructor or a property is derived when a call needs it). */
  readonly eager: boolean;
}

export interface LocalPlan {
  readonly byDeclaration: ReadonlyMap<ts.Node, PlannedDeclaration>;
  /** Owners before their members, in source order. */
  readonly ordered: readonly PlannedDeclaration[];
}

const PLAN_SLOT = "localDeclarationPlans";

function isUnit(node: ts.Node): node is LocalUnit {
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) {
    return node.name !== undefined && !isModuleLevelDeclaration(node);
  }
  if (ts.isClassExpression(node)) {
    // A class expression that a variable, property or assignment holds is reached through that binding (a local value binding, or a module-level handler); only a named one that nothing binds is a declaration of its own.
    const parent = node.parent;
    const bound = ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isBinaryExpression(parent);
    return node.name !== undefined && !bound && !isModuleLevelDeclaration(node);
  }
  return false;
}

function identifierText(name: ts.PropertyName | ts.BindingName | undefined): string | undefined {
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

/** The name an enclosing node adds to the scope chain, if it has one. */
function scopeNameOf(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)) return node.name?.text;
  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return identifierText(node.name);
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isModuleDeclaration(node)) return node.name.text;
  if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) return ts.isIdentifier(node.name) ? node.name.text : undefined;
  return undefined;
}

function scopeChainOf(node: ts.Node): string {
  const parts: string[] = [];
  for (let current: ts.Node | undefined = node.parent; current !== undefined && !ts.isSourceFile(current); current = current.parent) {
    const name = scopeNameOf(current);
    if (name !== undefined) parts.unshift(name);
  }
  return parts.join(".");
}

/** The names the module scope of the file binds to a node of the graph (top-level declarations, variables and CommonJS exports). */
function moduleLevelNames(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const addBinding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      names.add(name.text);
      return;
    }
    for (const element of name.elements) if (!ts.isOmittedExpression(element)) addBinding(element.name);
  };
  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) addBinding(declaration.name);
    } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      const match = matchCjsExportAssignment(statement.expression);
      if (match !== undefined) names.add(match.exportName);
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isModuleDeclaration(statement)) &&
      statement.name !== undefined
    ) {
      names.add(statement.name.text);
    }
  }
  return names;
}

interface Group {
  readonly units: LocalUnit[];
  readonly bare: string;
  name: string;
}

/** Assigns the node name of every group of local declarations (merged declarations of one symbol form one group). */
function assignNames(groups: readonly Group[], claimed: ReadonlySet<string>): void {
  const bareCounts = new Map<string, number>();
  for (const group of groups) bareCounts.set(group.bare, (bareCounts.get(group.bare) ?? 0) + 1);
  const taken = new Set<string>(claimed);
  const rest: Group[] = [];
  for (const group of groups) {
    if (bareCounts.get(group.bare) === 1 && !claimed.has(group.bare)) {
      group.name = group.bare;
      taken.add(group.bare);
    } else rest.push(group);
  }
  const chainOf = (group: Group): string => {
    const chain = scopeChainOf(group.units[0] as LocalUnit);
    return chain === "" ? group.bare : `${chain}.${group.bare}`;
  };
  const chainCounts = new Map<string, number>();
  for (const group of rest) chainCounts.set(chainOf(group), (chainCounts.get(chainOf(group)) ?? 0) + 1);
  for (const group of rest) {
    const chain = chainOf(group);
    if (chainCounts.get(chain) === 1 && !taken.has(chain)) {
      group.name = chain;
      taken.add(chain);
      continue;
    }
    const first = group.units[0] as LocalUnit;
    const { line, character } = first.getSourceFile().getLineAndCharacterOfPosition(first.getStart());
    group.name = `@${String(line + 1)}:${String(character + 1)}.${chain}`;
  }
}

function kindOfUnit(unit: LocalUnit): NodeKind {
  if (ts.isFunctionDeclaration(unit)) return "Function";
  return ts.isInterfaceDeclaration(unit) ? "Interface" : "Class";
}

function buildPlan(context: AnalysisContext, sourceFile: ts.SourceFile): LocalPlan {
  const units: LocalUnit[] = [];
  walkPreOrder<undefined>(sourceFile, undefined, (node) => {
    if (isUnit(node)) units.push(node);
    return undefined;
  });
  const bySymbol = new Map<ts.Symbol | ts.Node, Group>();
  const groups: Group[] = [];
  for (const unit of units) {
    const nameNode = unit.name as ts.Identifier;
    const key = context.checker.getSymbolAtLocation(nameNode) ?? unit;
    let group = bySymbol.get(key);
    if (group === undefined) {
      group = { units: [], bare: nameNode.text, name: nameNode.text };
      bySymbol.set(key, group);
      groups.push(group);
    }
    group.units.push(unit);
  }
  assignNames(groups, moduleLevelNames(sourceFile));

  const byDeclaration = new Map<ts.Node, PlannedDeclaration>();
  const ordered: PlannedDeclaration[] = [];
  const add = (planned: PlannedDeclaration): void => {
    byDeclaration.set(planned.declaration, planned);
    ordered.push(planned);
  };
  for (const group of groups) {
    for (const unit of group.units) {
      const planned: PlannedDeclaration = { declaration: unit, kind: kindOfUnit(unit), qualifiedName: boundName(group.name), owner: undefined, eager: true };
      add(planned);
      if (ts.isFunctionDeclaration(unit)) continue;
      for (const member of unit.members) {
        const memberName = ts.isConstructorDeclaration(member) ? "constructor" : ts.isMethodDeclaration(member) || ts.isMethodSignature(member) || ts.isPropertyDeclaration(member) || ts.isPropertySignature(member) ? (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name) ? member.name.text : undefined) : undefined;
        if (memberName === undefined) continue;
        add({
          declaration: member,
          kind: "Method",
          qualifiedName: boundName(`${planned.qualifiedName}.${memberName}`),
          owner: planned,
          eager: ts.isMethodDeclaration(member) || ts.isMethodSignature(member),
        });
      }
    }
  }
  ordered.sort((a, b) => a.declaration.pos - b.declaration.pos);
  return { byDeclaration, ordered };
}

/** The plan of the local (function-local, block-level and namespace) declarations of one file, built once. */
export function localPlanOf(context: AnalysisContext, sourceFile: ts.SourceFile): LocalPlan {
  const perFile = lazySlot(context, PLAN_SLOT, () => new Map<ts.SourceFile, LocalPlan>());
  let plan = perFile.get(sourceFile);
  if (plan === undefined) {
    plan = buildPlan(context, sourceFile);
    perFile.set(sourceFile, plan);
  }
  return plan;
}

/** The planned local declaration `declaration` is, if any. */
export function plannedDeclarationOf(context: AnalysisContext, declaration: ts.Node): PlannedDeclaration | undefined {
  if (!ts.isFunctionDeclaration(declaration) && !ts.isClassDeclaration(declaration) && !ts.isInterfaceDeclaration(declaration) && !ts.isClassExpression(declaration) && !ts.isMethodDeclaration(declaration) && !ts.isMethodSignature(declaration) && !ts.isConstructorDeclaration(declaration) && !ts.isPropertyDeclaration(declaration) && !ts.isPropertySignature(declaration)) return undefined;
  if (isModuleLevelDeclaration(declaration)) return undefined;
  return localPlanOf(context, declaration.getSourceFile()).byDeclaration.get(declaration);
}
