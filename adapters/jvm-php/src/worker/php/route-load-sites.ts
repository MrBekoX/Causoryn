/**
 * The places of a file that load a routes file, read as the facts `loader-finish.ts` joins with the routes of the loaded files:
 * - `Route::prefix('admin')->group(base_path('routes/admin.php'))` and `Route::group([...], <path>)`: the loaded file's routes take the prefix, the namespace and the controller of the
 *   group (`Router::group` -> `loadRoutes` -> `require`); a group whose routes are a closure is not a load (`routes.ts` reads it);
 * - `require __DIR__.'/auth.php';` in a routes file or in the code a loader runs: the file is a part of the file that requires it, so it has the position of the statement;
 * - `Application::configure(...)->withRouting(web:, api:, apiPrefix:, then:)` (`laravel-boot.ts`).
 * A path is a string, `__DIR__`, `base_path(...)` and `dirname(...)` joined by the `.` operator; any other expression is not read, and that is said in a warning.
 */
import { codeChild } from "../extras.js";
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import { pathValue } from "./imports.js";
import { argument } from "./route-args.js";
import { inLoaderPosition, loadContextAt, originAt } from "./route-context.js";
import type { PlacedLoadSite } from "./route-facts.js";
import { CONDITIONAL_REASON, isPathExpression, isRoutesDirFile, targetOf } from "./route-loads.js";
import { warn, type ChainPlan, type PhpState } from "./state.js";

/** Most places of one file that load a file; a file of a request has a handful. */
const MAX_SITES = 64;

/** Adds a site; past the cap one warning says that the rest was not read. */
export function addSite(state: PhpState, site: PlacedLoadSite): void {
  if (state.loads.length < MAX_SITES) {
    state.loads.push(site);
  } else if (state.loads.length === MAX_SITES) {
    state.loads.push({ ...site, target: undefined });
    warn(state, `more than ${String(MAX_SITES)} places of this file load a routes file; the rest were not read`);
  }
}

/** The argument of a group call that holds its routes, when that argument is a path expression (a file) and not a closure. */
export function loadPathArgument(node: TreeNodeLike, plan: ChainPlan): TreeNodeLike | undefined {
  const routes = argument(node, plan.bare ? 1 : 0);
  return routes !== null && isPathExpression(routes) ? routes : undefined;
}

/** What the group call and the groups around it give the file that it loads. */
export interface GroupFrame {
  readonly prefix: string;
  readonly unknown: boolean;
  readonly handlerUnknown: boolean;
  readonly namespace: string | undefined;
  readonly namespaceAbsolute: boolean;
}

/** Records the load of `Route::...->group(<path>)`. */
export function recordGroupLoad(state: PhpState, node: TreeNodeLike, plan: ChainPlan, pathNode: TreeNodeLike, frame: GroupFrame): void {
  const line = node.startPosition.row + 1;
  state.loader = true;
  const context = loadContextAt(state, plan.depth);
  if (context === "unknown" || frame.unknown) {
    warn(state, `line ${String(line)}: a route group loads a file where it is not known to run, or its prefix is not read; the routes of that file were not placed`);
    return;
  }
  const value = pathValue(state, pathNode, 0);
  const target = value === undefined ? undefined : targetOf(value, pathNode);
  if (target === undefined) {
    warn(state, `line ${String(line)}: the path of the file that a route group loads is not read; the routes of that file were not placed`);
    return;
  }
  const sure = plan.classification === "verified" && context === "stmt";
  const root = inLoaderPosition(state, plan.depth);
  const origin = root ? originAt(state, plan.depth, line) : undefined;
  if (root && origin === undefined) {
    warn(state, `line ${String(line)}: a route group loads a file in code that is not a method of a named class or a loader closure; the routes of that file were not placed`);
    return;
  }
  addSite(state, {
    target,
    line,
    root,
    ...(origin === undefined ? {} : { origin }),
    prefix: frame.prefix,
    ...(frame.namespace === undefined ? {} : { namespace: frame.namespace }),
    namespaceAbsolute: frame.namespaceAbsolute,
    handlerUnknown: frame.handlerUnknown,
    ...(context === "conditional" ? { doubt: CONDITIONAL_REASON } : {}),
    verified: sure,
  });
}

/** Why the routes of a file that a form other than the statement `require __DIR__.'/x.php';` loads are not sure. */
export const INCLUDE_FORM_REASON =
  "the file is loaded by a form that is not read as PHP runs it (require_once and include_once skip a file that was already included, include goes on when the file is missing, and a require inside an expression runs only under the condition that the expression holds), so its routes may not be registered, or not under this prefix";

/** The expression statement that holds the include at `depth` through expressions only (an assignment, a parenthesis, `and`, `or`), or `-1` when a statement of another kind holds it. */
function statementOf(state: PhpState, depth: number): number {
  for (let at = depth - 1; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (type === "expression_statement") return at;
    if (!/_expression$/u.test(type) && type !== "argument" && type !== "arguments") return -1;
  }
  return -1;
}

/**
 * Called for `require`, `include` and their `_once` forms: a statement of a routes file (or of loader code) that includes a file with a path that is read. Only the statement
 * `require <path>;` is read as the framework runs it; every other form places the file with a doubt (`INCLUDE_FORM_REASON`).
 */
export function enterRequire(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const plain = node.type === "require_expression" && state.kinds[depth - 1] === "expression_statement";
  // The statement that holds an include inside an expression is the place of the include.
  const statement = plain ? depth : statementOf(state, depth) + 1;
  if (statement <= 0) return;
  const root = inLoaderPosition(state, statement);
  if (!root && !isRoutesDirFile(state.file.path)) return;
  const operand = codeChild(node, 0);
  const value = operand === null ? undefined : pathValue(state, operand, 0);
  const target = operand === null || value === undefined ? undefined : targetOf(value, operand);
  if (target === undefined) return;
  const context = loadContextAt(state, statement);
  const group = state.groups[state.groups.length - 1];
  if (context === "unknown" || group?.unknownPrefix === true) return;
  const line = node.startPosition.row + 1;
  const origin = root ? originAt(state, statement, line) : undefined;
  if (root && origin === undefined) return;
  addSite(state, {
    target,
    line,
    root,
    ...(origin === undefined ? {} : { origin }),
    prefix: group?.prefix ?? "/",
    ...(group?.namespace === undefined ? {} : { namespace: group.namespace }),
    namespaceAbsolute: group?.namespaceAbsolute ?? false,
    handlerUnknown: group?.handlerUnknown === true || group?.controller !== undefined,
    ...(!plain ? { doubt: INCLUDE_FORM_REASON } : context === "conditional" ? { doubt: CONDITIONAL_REASON } : {}),
    verified: plain && context === "stmt" && (group?.classification ?? "verified") === "verified",
  });
}
