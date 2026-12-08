/**
 * Where a route call stands. A Laravel route is registered when the statement that holds it runs, so a route is read as the route of the file only in the positions that are known to
 * run once and unconditionally: an expression statement directly in the file (or in a braced namespace), or directly in the body of a route group closure whose group is itself in such
 * a position (`Route::prefix('a')->group(function () { ... })`). Anything else is not read as a route of the file:
 * - under a condition or in a loop (`if`, `switch`, `match`, `try`, `foreach`, ...) the route exists when the condition holds, so it is registered at the same path but not for sure
 *   (`conditional`: the route is `heuristic`);
 * - in a function, a method, an arrow function or a closure that no group runs (a closure held in a variable, a named function) it is registered when and where that code runs, which the
 *   reader does not follow (`unknown`: the route is not emitted).
 * - after a `return`, a `throw` or an `exit` of the same body (an `if (...) { return; }` before it too) it is `conditional` as well (`exits.ts`): the statement runs only when that was not taken.
 * The position is read from the node types of the ancestors, which the walk keeps in `PhpState.kinds`.
 */
import { providerFactsOf } from "./provider-facts.js";
import type { Origin } from "./route-facts.js";
import { currentNamedClass, mayHaveLeft, type PhpState, type RouteContext, type RouteGroup } from "./state.js";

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
  // A statement that follows a `return`, a `throw` or an `exit` of its body runs only when that one was not taken (`exits.ts`): it is read as a statement under a condition.
  let result: RouteContext = mayHaveLeft(state) ? "conditional" : "stmt";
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

/**
 * The context of a statement that loads a routes file. It is read where a provider runs it, which is a method of a class, as well as where a routes file runs: a statement in a method is a
 * statement that runs when the method runs (the one form of a method body that is read, and only for loads). Whether the method runs is not decided here: that depends on the class (is it
 * registered, does it extend `RouteServiceProvider`) and on the method (`boot`, `register`, `map`, a method that `map` calls), and the step that joins the request decides it
 * (`provider-runs.ts`).
 */
export function loadContextAt(state: PhpState, depth: number): RouteContext {
  const own = contextAt(state, depth);
  if (own !== "unknown" || state.kinds[depth - 1] !== "expression_statement") return own;
  let result: RouteContext = mayHaveLeft(state) ? "conditional" : "stmt";
  for (let at = depth - 2; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (TRANSPARENT.has(type)) continue;
    if (CONDITIONAL.has(type)) {
      result = worse(result, "conditional");
      continue;
    }
    return type === "method_declaration" && currentNamedClass(state) !== undefined && state.anonymous === 0 ? result : "unknown";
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

/**
 * Where the statement that starts at `depth` runs from, when it runs where a loader runs: in the closure that a loader runs (`then:` or `using:` of `withRouting`, the closure of
 * `$this->routes(...)`) or in a method of a named class. `undefined` for a statement of a routes file, and for a method of an anonymous class or a function.
 */
export function originAt(state: PhpState, depth: number, line: number): Origin | undefined {
  let closures = 0;
  for (let at = depth - 2; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (type === "program" || type === "namespace_definition") return undefined;
    if (type === "anonymous_function") {
      const root = state.rootClosures.get(state.closureStarts[state.closureStarts.length - 1 - closures] ?? -1);
      if (root !== undefined) {
        return {
          container: root.container,
          rank: [...root.base, line],
          ...(root.provider === undefined
            ? {}
            : { provider: { class: root.provider.class, method: root.provider.method, inRoutesClosure: true, ...(root.provider.doubtLine === undefined ? {} : { doubtLine: root.provider.doubtLine }) } }),
        };
      }
      closures += 1;
    }
    if (type === "method_declaration") {
      const owner = currentNamedClass(state);
      const caller = state.callers[state.callers.length - 1] ?? "";
      if (owner === undefined || state.anonymous > 0 || closures > 0) return undefined;
      const method = caller.slice(caller.lastIndexOf(".") + 1);
      providerFactsOf(state, owner);
      // The statements of `register()` run before the ones of `boot()`: every provider registers before any boots.
      return { container: `provider:${owner.qualifiedName}`, rank: [method.toLowerCase() === "register" ? 0 : 1, line], provider: { class: owner.qualifiedName, method, inRoutesClosure: false } };
    }
  }
  return undefined;
}
