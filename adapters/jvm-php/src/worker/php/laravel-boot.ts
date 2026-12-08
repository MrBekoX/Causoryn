/**
 * The routes that the application bootstrap registers itself, and the files it loads: `Application::configure(...)->withRouting(health: '/up')` registers `GET /up`, served by the framework's
 * `HealthCheck` (laravel/framework 13 `ApplicationBuilder::buildRoutingCallback`; 12 registers a closure instead, so the handler is not there in both supported versions and the
 * route is `heuristic`). The call is read only when its chain starts at `Illuminate\Foundation\Application::configure` and the path is a string literal.
 * `withRouting(web:, api:, apiPrefix:, then:)` loads files (`ApplicationBuilder::buildRoutingCallback`): each `web` file as it is, each `api` file inside
 * `Route::middleware('api')->prefix($apiPrefix)` (`api` unless `apiPrefix` says another prefix, `''` for none), and `then` is a closure that runs where a routes file runs.
 * The same goes for the closure of `$this->routes(...)` of a service provider.
 */
import { codeChild, codeChildCount } from "../extras.js";
import type { RouteDecl, TreeNodeLike } from "../types.js";
import { identify } from "./attributes.js";
import { pathValue } from "./imports.js";
import { joinPath, methodName, namedArgument, positionalArguments } from "./route-args.js";
import { addSite } from "./route-load-sites.js";
import { isPathExpression, targetOf } from "./route-loads.js";
import { warn, type PhpState } from "./state.js";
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

/** Records the files of one `web:` or `api:` argument as loads of the bootstrap. */
function loadFiles(state: PhpState, call: TreeNodeLike, label: string, prefix: string | undefined): void {
  const value = namedArgument(call, label);
  if (value === undefined || value.type === "null") return;
  const line = call.startPosition.row + 1;
  const nodes = pathNodes(value);
  if (nodes === undefined || prefix === undefined) {
    warn(state, `line ${String(line)}: the \`${label}\` routes files of withRouting are not read (a path or a prefix that is not a literal); their routes were not placed`);
    return;
  }
  for (const item of nodes) {
    const text = pathValue(state, item, 0);
    const target = text === undefined ? undefined : targetOf(text, item);
    if (target === undefined) {
      warn(state, `line ${String(line)}: a \`${label}\` routes file of withRouting has a path that is not read; its routes were not placed`);
      continue;
    }
    addSite(state, { target, line, root: true, prefix: joinPath([prefix]), namespaceAbsolute: false, handlerUnknown: false, verified: true });
  }
}

/** True for `$this->routes(...)`, the call of a service provider that runs the routes of the application. */
function isProviderRoutes(node: TreeNodeLike): boolean {
  return node.type === "member_call_expression" && methodName(node) === "routes" && node.childForFieldName("object")?.text === "$this";
}

/** Called for a member call: reads the loading calls of the bootstrap and of a provider, and registers the health route of `withRouting(health: LIT)`. */
export function enterBootstrap(state: PhpState, node: TreeNodeLike): void {
  if (isProviderRoutes(node)) {
    const closure = positionalArguments(node)?.[0];
    state.loader = true;
    if (closure?.type === "anonymous_function") state.rootClosures.add(closure.startIndex);
    return;
  }
  if (node.type !== "member_call_expression" || methodName(node) !== "withrouting" || !startsAtConfigure(state, node)) return;
  state.loader = true;
  const apiPrefix = namedArgument(node, "apiPrefix");
  loadFiles(state, node, "web", "");
  loadFiles(state, node, "api", apiPrefix === undefined ? "api" : literalString(apiPrefix));
  const then = namedArgument(node, "then");
  if (then?.type === "anonymous_function") state.rootClosures.add(then.startIndex);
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
  state.extras.push({ route, namespaceAbsolute: false, domain: false });
}
