import ts from "typescript";

/**
 * WP9c cyclomatic complexity of the TypeScript / JavaScript adapter.
 *
 * Every `Function`, `Method` and `Test` node the adapter emits with a body carries
 * `attributes.cyclomatic = 1 + D`, D being the decision points inside the node's own body
 * (spec: docs/superpowers/plans/2026-12-05-wp9c-complexity.md, sections 1-4):
 *
 * - counted: `if` (so every `else if`), `?:`, `for`, `for-in`, `for-of`, `while`, `do-while`,
 *   each `case` (not `default`), each `catch` clause, each `&&` and `||`;
 * - not counted: `else`, `finally`, `?.`, `??`, `??=`, `&&=`, `||=`, `try`, `break`/`continue`/
 *   `return`, labels, and everything inside a type;
 * - a function-like the adapter emitted as its own Function/Method/Test node belongs to that
 *   node, so the enclosing walk skips it. Everything else nested (callbacks, bound arrow
 *   functions, which are `Handler` nodes and carry no metric, accessors, constructors, local
 *   classes without a method node) counts toward the enclosing node;
 * - several bodies merged into one node (same qualified name in a file): bodies declared in the
 *   same scope are a redefinition and add up, 1 + sum(D); bodies of different scopes (same-named
 *   local functions or classes in different functions) and `Test` bodies (same-titled tests) only
 *   share the node's name, so the node takes the largest of its units, never their sum;
 * - the walk reuses the parsed AST (no second parse) on an explicit stack, because the nesting
 *   screen admits chains of thousands of binary-operator links; it is bounded by a per-body
 *   visit budget, and a value above the cap or an exhausted budget is reported as the cap.
 */

/** Largest value the metric takes. */
export const CYCLOMATIC_CAP = 100000;

/** Per-body work budget, in visited syntax nodes (nodes of skipped subtrees count one). */
export const CYCLOMATIC_MAX_BODY_VISITS = 2_000_000;

/** Node kinds that carry the metric. */
const METRIC_KINDS: ReadonlySet<string> = new Set(["Function", "Method", "Test"]);

/** What the tracker needs of a graph node record (kept structural: this module must not import the assembler). */
export interface MetricRecord {
  readonly ref: { readonly kind: string; readonly relativePath?: string | undefined };
}

export interface DecisionCount {
  readonly decisions: number;
  /** True when the visit budget ran out before the walk finished; `decisions` is then partial. */
  readonly exhausted: boolean;
}

/** A function-like declaration or expression that has a body. */
export type FunctionBodyOwner = (
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
) & { readonly body: ts.ConciseBody };

function isDecisionPoint(node: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.IfStatement:
    case ts.SyntaxKind.ConditionalExpression:
    case ts.SyntaxKind.ForStatement:
    case ts.SyntaxKind.ForInStatement:
    case ts.SyntaxKind.ForOfStatement:
    case ts.SyntaxKind.WhileStatement:
    case ts.SyntaxKind.DoStatement:
    case ts.SyntaxKind.CaseClause:
    case ts.SyntaxKind.CatchClause:
      return true;
    case ts.SyntaxKind.BinaryExpression: {
      const operator = (node as ts.BinaryExpression).operatorToken.kind;
      return operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.BarBarToken;
    }
    default:
      return false;
  }
}

/**
 * Decision points under `root` (a function body), not entering any node of `skip` (the
 * function-likes that are nodes of their own). Iterative; stops after `maxVisits` nodes.
 */
export function countDecisionPoints(
  root: ts.Node,
  skip: ReadonlySet<ts.Node>,
  maxVisits: number = CYCLOMATIC_MAX_BODY_VISITS,
): DecisionCount {
  let decisions = 0;
  let visits = 0;
  const pending: ts.Node[] = [root];
  const push = (child: ts.Node): undefined => {
    pending.push(child);
    return undefined;
  };
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    visits += 1;
    if (visits > maxVisits) return { decisions, exhausted: true };
    if (skip.has(node)) continue;
    if (isDecisionPoint(node)) decisions += 1;
    ts.forEachChild(node, push);
  }
  return { decisions, exhausted: false };
}

/**
 * The function-like with a body behind a declaration: the declaration itself, or the function a
 * property initializer holds (`class A { run = () => {...} }`); undefined for signatures,
 * ambient declarations and abstract members.
 */
export function functionBodyOwner(declaration: ts.Node): FunctionBodyOwner | undefined {
  let candidate: ts.Node | undefined = declaration;
  if (ts.isPropertyDeclaration(declaration)) {
    candidate = declaration.initializer;
    while (candidate !== undefined && ts.isParenthesizedExpression(candidate)) candidate = candidate.expression;
  }
  if (candidate === undefined) return undefined;
  if (
    ts.isFunctionDeclaration(candidate) ||
    ts.isMethodDeclaration(candidate) ||
    ts.isConstructorDeclaration(candidate) ||
    ts.isFunctionExpression(candidate) ||
    ts.isArrowFunction(candidate)
  ) {
    return candidate.body === undefined ? undefined : (candidate as FunctionBodyOwner);
  }
  return undefined;
}

function metricValue(decisions: number): number {
  return Math.min(CYCLOMATIC_CAP, 1 + decisions);
}

/** Nodes whose children are the declarations of one scope (a statement list, a class body or an object literal). */
function isScopeContainer(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isClassLike(node) ||
    ts.isObjectLiteralExpression(node)
  );
}

/**
 * The scope a body is declared in: the container (source file, block, module block, case clause,
 * class body, object literal) of the statement or member that holds it. Bodies that share a node
 * *and* a scope are a redefinition of one declaration; bodies of different scopes only share the
 * node's name (two object literals that each define `run` are two scopes).
 *
 * `scopes` memoises the climb for one `apply()` call: every non-container node passed on the way is
 * mapped to the container found, so owners under one deep chain resolve in O(1) after the first.
 */
function declarationScope(owner: ts.Node, scopes: Map<ts.Node, ts.Node>): ts.Node {
  const passed: ts.Node[] = [];
  let node: ts.Node = owner;
  let scope: ts.Node;
  for (;;) {
    const known = scopes.get(node);
    if (known !== undefined) {
      scope = known;
      break;
    }
    passed.push(node);
    const parent = node.parent;
    if (parent === undefined) {
      scope = node;
      break;
    }
    if (isScopeContainer(parent)) {
      scope = parent;
      break;
    }
    node = parent;
  }
  for (const visited of passed) scopes.set(visited, scope);
  return scope;
}

/**
 * The value of one node. Bodies declared in the same scope form one unit and add up (1 + sum D);
 * the node's value is the largest such unit, so same-named local functions, classes or object
 * literals of different scopes never add up into a false hotspot (spec section 1). Every `Test`
 * body is a unit of its own: two tests with the same title are two tests, not a redefinition. A
 * node with a single body is a unit of its own too, so its scope is never looked up.
 */
function nodeValue(
  kind: string,
  owners: ReadonlySet<FunctionBodyOwner>,
  separateNodes: ReadonlySet<ts.Node>,
  maxVisits: number,
  scopes: Map<ts.Node, ts.Node>,
): number {
  const groupByScope = owners.size > 1 && kind !== "Test";
  const decisionsByUnit = new Map<ts.Node, number>();
  for (const owner of owners) {
    const counted = countDecisionPoints(owner.body, separateNodes, maxVisits);
    if (counted.exhausted) return CYCLOMATIC_CAP;
    const unit = groupByScope ? declarationScope(owner, scopes) : owner;
    decisionsByUnit.set(unit, (decisionsByUnit.get(unit) ?? 0) + counted.decisions);
  }
  let largest = 0;
  for (const decisions of decisionsByUnit.values()) largest = Math.max(largest, decisions);
  return metricValue(largest);
}

/**
 * Collects, while the analysis phases create nodes, the function-like declarations behind every
 * Function/Method/Test node, and writes `cyclomatic` once all phases are done (only then is it
 * known which nested function-likes are nodes of their own).
 */
export class CyclomaticTracker<R extends MetricRecord> {
  private readonly ownersByFile = new Map<string, Map<R, Set<FunctionBodyOwner>>>();

  /** Records that `declaration` is (one of) the body-carrying declarations of `record`. */
  track(record: R, declaration: ts.Node): void {
    if (!METRIC_KINDS.has(record.ref.kind) || record.ref.relativePath === undefined) return;
    const owner = functionBodyOwner(declaration);
    if (owner === undefined) return;
    let records = this.ownersByFile.get(record.ref.relativePath);
    if (records === undefined) {
      records = new Map();
      this.ownersByFile.set(record.ref.relativePath, records);
    }
    const owners = records.get(record);
    if (owners === undefined) records.set(record, new Set([owner]));
    else owners.add(owner);
  }

  /** Hands the value of every tracked node of one file to `write` (which stores `attributes.cyclomatic`). */
  apply(
    relativePath: string,
    write: (record: R, cyclomatic: number) => void,
    maxVisits: number = CYCLOMATIC_MAX_BODY_VISITS,
  ): void {
    const records = this.ownersByFile.get(relativePath);
    if (records === undefined) return;
    const separateNodes = new Set<ts.Node>();
    for (const owners of records.values()) for (const owner of owners) separateNodes.add(owner);

    const scopes = new Map<ts.Node, ts.Node>();
    const values = new Map<R, number>();
    for (const [record, owners] of records) {
      values.set(record, nodeValue(record.ref.kind, owners, separateNodes, maxVisits, scopes));
    }
    for (const [record, value] of values) write(record, value);
  }
}
