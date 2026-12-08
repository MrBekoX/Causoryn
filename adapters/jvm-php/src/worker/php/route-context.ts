/**
 * Where a route call stands. A Laravel route is registered when the statement that holds it runs, so a route is read as the route of the file only in the positions that are known to
 * run once and unconditionally: an expression statement directly in the file (or in a braced namespace), or directly in the body of a route group closure whose group is itself in such
 * a position (`Route::prefix('a')->group(function () { ... })`). Anything else is not read as a route of the file:
 * - under a condition or in a loop (`if`, `switch`, `match`, `try`, `foreach`, ...) the route exists when the condition holds, so it is registered at the same path but not for sure
 *   (`conditional`: the route is `heuristic`);
 * - in a function, a method, an arrow function or a closure that no group runs (a closure held in a variable, a named function) it is registered when and where that code runs, which the
 *   reader does not follow (`unknown`: the route is not emitted).
 * The position is read from the node types of the ancestors, which the walk keeps in `PhpState.kinds`.
 */
import type { PhpState, RouteContext, RouteGroup } from "./state.js";

const ORDER: readonly RouteContext[] = ["stmt", "conditional", "unknown"];

/** The less certain of two contexts. */
export function worse(first: RouteContext, second: RouteContext): RouteContext {
  return ORDER.indexOf(first) >= ORDER.indexOf(second) ? first : second;
}

/** Statements and blocks the route is registered under a condition or a loop of. */
const CONDITIONAL: ReadonlySet<string> = new Set([
  "if_statement",
  "else_clause",
  "else_if_clause",
  "colon_block",
  "switch_statement",
  "switch_block",
  "case_statement",
  "default_statement",
  "match_expression",
  "match_block",
  "match_conditional_expression",
  "match_default_expression",
  "try_statement",
  "catch_clause",
  "finally_clause",
  "foreach_statement",
  "for_statement",
  "while_statement",
  "do_statement",
]);

/** Ancestors that make no difference to whether the statement runs. */
const TRANSPARENT: ReadonlySet<string> = new Set(["compound_statement", "declare_statement"]);

/** The group whose closure is the `index`-th closure the walk is inside, counted from the innermost one. */
function groupOfClosure(state: PhpState, index: number): RouteGroup | undefined {
  const start = state.closureStarts[state.closureStarts.length - 1 - index];
  return start === undefined ? undefined : state.groups.find((group) => group.closureAt === start);
}

/**
 * The context of the top node of a call chain, which the walk entered at `depth`. The chain must be a whole expression statement; the statement's ancestors then decide.
 */
export function contextAt(state: PhpState, depth: number): RouteContext {
  if (state.kinds[depth - 1] !== "expression_statement") return "unknown";
  let result: RouteContext = "stmt";
  let closures = 0;
  for (let at = depth - 2; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (type === "program" || type === "namespace_definition") return result;
    if (TRANSPARENT.has(type)) continue;
    if (CONDITIONAL.has(type)) {
      result = worse(result, "conditional");
      continue;
    }
    if (type === "anonymous_function") {
      // The closure that a loader runs (`then:` of `withRouting`, the closure of `$this->routes(...)`) is a routes file of its own: its statements run once, where they are written.
      if (state.rootClosures.has(state.closureStarts[state.closureStarts.length - 1 - closures] ?? -1)) return result;
      // The statements of a route group closure belong to the group: its position is the position of the routes (the group is entered before its closure is).
      const group = groupOfClosure(state, closures);
      closures += 1;
      return group === undefined ? "unknown" : worse(result, group.context);
    }
    return "unknown";
  }
  return result;
}

/** The methods of a service provider that run when the application starts: `boot`, `register`, `map` and the `mapWebRoutes` of Laravel 7 to 10. */
const LOADING_METHODS = /^(?:boot|register|map|map\w*routes)$/iu;

/**
 * The context of a statement that loads a routes file. It is read where a provider runs it, which is a method that runs when the application starts, as well as where a routes file
 * runs: a statement in such a method is a statement that runs (the one form of a method body that is read, and only for loads).
 */
export function loadContextAt(state: PhpState, depth: number): RouteContext {
  const own = contextAt(state, depth);
  if (own !== "unknown" || state.kinds[depth - 1] !== "expression_statement") return own;
  let result: RouteContext = "stmt";
  for (let at = depth - 2; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (TRANSPARENT.has(type)) continue;
    if (CONDITIONAL.has(type)) {
      result = worse(result, "conditional");
      continue;
    }
    if (type === "method_declaration") {
      const caller = state.callers[state.callers.length - 1] ?? "";
      return LOADING_METHODS.test(caller.slice(caller.lastIndexOf(".") + 1)) ? result : "unknown";
    }
    return "unknown";
  }
  return "unknown";
}

/** The group whose closure directly holds the statement that starts at `depth`: its `$router` parameter is a router. `undefined` when the statement is not directly in a group closure. */
export function enclosingGroup(state: PhpState, depth: number): RouteGroup | undefined {
  if (state.kinds[depth - 1] !== "expression_statement") return undefined;
  for (let at = depth - 2; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (type === "anonymous_function") return groupOfClosure(state, 0);
    if (!TRANSPARENT.has(type) && !CONDITIONAL.has(type)) return undefined;
  }
  return undefined;
}

/**
 * True when the statement that starts at `depth` runs where the application loads its routes on its own: in the closure that a loader runs, or in a method that runs when a provider
 * starts. A statement of a routes file (the file itself, or the closure of a group in it) is not: the file gets its prefix from whoever loads it.
 */
export function inLoaderPosition(state: PhpState, depth: number): boolean {
  let closures = 0;
  for (let at = depth - 2; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (type === "method_declaration") return true;
    if (type === "program" || type === "namespace_definition") return false;
    if (type === "anonymous_function") {
      if (state.rootClosures.has(state.closureStarts[state.closureStarts.length - 1 - closures] ?? -1)) return true;
      closures += 1;
    }
  }
  return false;
}
