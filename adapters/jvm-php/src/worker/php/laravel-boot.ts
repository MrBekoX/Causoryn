/**
 * The routes that the application bootstrap registers itself, and the files it loads: `Application::configure(...)->withRouting(health: '/up')` registers `GET /up`, served by the framework's
 * `HealthCheck` (laravel/framework 13 `ApplicationBuilder::buildRoutingCallback`; 12 registers a closure instead, so the handler is not there in both supported versions and the
 * route is `heuristic`). The call is read only when its chain starts at `Illuminate\Foundation\Application::configure` and the path is a string literal.
 * `withRouting(web:, api:, apiPrefix:, then:)` loads files (`ApplicationBuilder::buildRoutingCallback`): each `api` file inside `Route::middleware('api')->prefix($apiPrefix)` (`api`
 * unless `apiPrefix` says another prefix, `''` for none), then the health route, then each `web` file as it is, then `then`, a closure that runs where a routes file runs. When `using:`
 * is a closure and `then:` is not, the closure is the whole loader and `web:`, `api:` and `health:` are not used (`withRouting`: `is_null($using) && (...) || is_callable($then)`).
 * The closure of `$this->routes(...)` of a service provider runs where a routes file runs as well. The order of those places is the order of the callback, and it is kept as the rank of
 * the load or the route (`route-facts.ts`).
 */
import { codeChild, codeChildCount } from "../extras.js";
import type { RouteDecl, TreeNodeLike } from "../types.js";
import { identify } from "./attributes.js";
import { pathValue } from "./imports.js";
import { joinPath, methodName, namedArgument, positionalArguments } from "./route-args.js";
import { addSite } from "./route-load-sites.js";
import type { PlacedExtras } from "./route-facts.js";
import { isPathExpression, targetOf } from "./route-loads.js";
import { noteRoutesCall, readWithProviders } from "./provider-facts.js";
import { loadContextAt } from "./route-context.js";
import { currentNamedClass, warn, type PhpState } from "./state.js";
import { compact, literalString } from "./syntax.js";

const APPLICATION: readonly string[] = ["Illuminate\\Foundation\\Application"];
const HEALTH_DOUBT = "the health route is served by the framework's HealthCheck class in Laravel 13 and later only";
const MAX_LINKS = 32;

/** True when the chain below `node` starts at `Application::configure(...)` of the framework class. */
function startsAtConfigure(state: PhpState, node: TreeNodeLike): boolean {
  let current: TreeNodeLike | null = node;
  for (let hops = 0; current !== null && hops <= MAX_LINKS; hops += 1) {
    if (current.type === "scoped_call_expression") {
      const scope = current.childForFieldName("scope");
      if (methodName(current) !== "configure" || scope === null || (scope.type !== "name" && scope.type !== "qualified_name")) return false;
      return identify(state, compact(scope.text), APPLICATION) !== undefined;
    }
    if (current.type !== "member_call_expression") return false;
    current = current.childForFieldName("object");
  }
  return false;
}

/** The values of a routes argument: one path expression or a list of them. */
function pathNodes(node: TreeNodeLike): TreeNodeLike[] | undefined {
  if (node.type !== "array_creation_expression") return isPathExpression(node) ? [node] : undefined;
  const found: TreeNodeLike[] = [];
  const count = codeChildCount(node);
  for (let at = 0; at < count && at < 64; at += 1) {
    const element = codeChild(node, at);
    const value = element !== null && element.type === "array_element_initializer" && codeChildCount(element) === 1 ? codeChild(element, 0) : null;
    if (value === null || !isPathExpression(value)) return undefined;
    found.push(value);
  }
  return found;
}

/** The container of the callback that `withRouting` builds in a file, and the phases of its work in the order `buildRoutingCallback` does them. */
const container = (state: PhpState): string => `app:${state.file.path}`;
const PHASE = { using: 0, api: 1, health: 2, web: 3, then: 4 } as const;

/** Records the files of one `web:` or `api:` argument as loads of the bootstrap. */
function loadFiles(state: PhpState, call: TreeNodeLike, label: "web" | "api", prefix: string | undefined): void {
  const value = namedArgument(call, label);
  if (value === undefined || value.type === "null") return;
  const line = call.startPosition.row + 1;
  const nodes = pathNodes(value);
  if (nodes === undefined || prefix === undefined) {
    warn(state, `line ${String(line)}: the \`${label}\` routes files of withRouting are not read (a path or a prefix that is not a literal); their routes were not placed`);
    return;
  }
  for (const [index, item] of nodes.entries()) {
    const text = pathValue(state, item, 0);
    const target = text === undefined ? undefined : targetOf(text, item);
    if (target === undefined) {
      warn(state, `line ${String(line)}: a \`${label}\` routes file of withRouting has a path that is not read; its routes were not placed`);
      continue;
    }
    addSite(state, { target, line, root: true, origin: { container: container(state), rank: [PHASE[label], index] }, prefix: joinPath([prefix]), namespaceAbsolute: false, handlerUnknown: false, verified: true });
  }
}

/** True for `$this->routes(...)`, the call of a service provider that runs the routes of the application. */
function isProviderRoutes(node: TreeNodeLike): boolean {
  return node.type === "member_call_expression" && methodName(node) === "routes" && node.childForFieldName("object")?.text === "$this";
}

/** The `using` argument of `withRouting`: `null` for an absent one or the literal `null`. */
function usingOf(call: TreeNodeLike): TreeNodeLike | null {
  const using = namedArgument(call, "using");
  return using === undefined || using.type === "null" ? null : using;
}

/** Records the closure of `$this->routes(closure)` of a service provider as a place that runs where a routes file runs. */
function enterProviderRoutes(state: PhpState, node: TreeNodeLike, depth: number): void {
  const closure = positionalArguments(node)?.[0];
  state.loader = true;
  const owner = currentNamedClass(state);
  if (closure?.type !== "anonymous_function" || owner === undefined || state.anonymous > 0) {
    warn(state, `line ${String(node.startPosition.row + 1)}: the closure of a routes() call is not a closure written in the call of a named class; the routes files it loads were not placed`);
    return;
  }
  const caller = state.callers[state.callers.length - 1] ?? "";
  if (!noteRoutesCall(state, owner, node.startPosition.row + 1)) return;
  // The call sets the closure only when it runs: a statement of its method that is not under a condition and does not follow code that may leave does. Anything else (an `if`, a loop, a
  // nested closure, an expression such as `return $this->routes(...)`) may not, and the routes the closure holds are then `heuristic`.
  const doubtLine = loadContextAt(state, depth) === "stmt" ? undefined : node.startPosition.row + 1;
  state.rootClosures.set(closure.startIndex, {
    container: `provider:${owner.qualifiedName}`,
    base: [2],
    provider: { class: owner.qualifiedName, method: caller.slice(caller.lastIndexOf(".") + 1), ...(doubtLine === undefined ? {} : { doubtLine }) },
  });
}

/** Called for a member call: reads the loading calls of the bootstrap and of a provider, and registers the health route of `withRouting(health: LIT)`. */
export function enterBootstrap(state: PhpState, node: TreeNodeLike, depth: number): void {
  if (isProviderRoutes(node)) {
    enterProviderRoutes(state, node, depth);
    return;
  }
  if (node.type !== "member_call_expression") return;
  const name = methodName(node);
  if ((name !== "withrouting" && name !== "withproviders") || !startsAtConfigure(state, node)) return;
  if (name === "withproviders") {
    readWithProviders(state, node);
    return;
  }
  state.loader = true;
  const using = usingOf(node);
  const then = namedArgument(node, "then");
  const thenCallable = then !== undefined && then.type !== "null";
  // `using` is the loader when it is given and `then` is not; a `then` replaces it with the callback that is built from `web`, `api`, `health` and `then`.
  if (using !== null && !thenCallable) {
    if (using.type === "anonymous_function") state.rootClosures.set(using.startIndex, { container: container(state), base: [PHASE.using] });
    else warn(state, `line ${String(node.startPosition.row + 1)}: the \`using\` argument of withRouting is not a closure written in the call; the routes files it loads were not placed`);
    return;
  }
  const apiPrefix = namedArgument(node, "apiPrefix");
  loadFiles(state, node, "web", "");
  loadFiles(state, node, "api", apiPrefix === undefined ? "api" : literalString(apiPrefix));
  if (then?.type === "anonymous_function") state.rootClosures.set(then.startIndex, { container: container(state), base: [PHASE.then] });
  else if (thenCallable) warn(state, `line ${String(node.startPosition.row + 1)}: the \`then\` argument of withRouting is not a closure written in the call; the routes files it loads were not placed`);
  const path = literalString(namedArgument(node, "health"));
  if (path === undefined || path === "") return;
  const route: RouteDecl = {
    verb: "GET",
    path: path.startsWith("/") ? path : `/${path}`,
    handler: { kind: "member", typeName: "\\Illuminate\\Foundation\\Http\\HealthCheck", member: "__invoke" },
    framework: "laravel",
    classification: "heuristic",
    doubt: HEALTH_DOUBT,
    line: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
  };
  state.routes.push(route);
  const extras: PlacedExtras = { route, namespaceAbsolute: false, domain: false, origin: { container: container(state), rank: [PHASE.health] }, exists: true };
  state.extras.push(extras);
}
