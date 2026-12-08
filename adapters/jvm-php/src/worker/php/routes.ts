/**
 * Laravel routes: `Route::get('/users', [UserController::class, 'index'])` and the chains and groups around it, read from the parse tree (never from text, so routes in comments,
 * strings and heredocs do not exist). The facade is verified when an import (or the full name) proves it, `heuristic` for the global alias `Route`, and ignored when `Route` stands
 * for another class (`route-chain.ts`).
 *
 * What is read (laravel/framework `Router`, `RouteRegistrar`, `RouteGroup`, `ResourceRegistrar`):
 * - the verbs `get post put patch delete options any query`, `match` with a literal list of verbs, `view`, `redirect`, `permanentRedirect`, `fallback`, and the resource calls
 *   (`route-resources.ts`); handlers as `route-handlers.ts` reads them;
 * - groups: `prefix`, `controller` and `namespace` of the chain or of the array of `Route::group([...], fn)`, nested groups added up (outer first). A group that is reached through
 *   something other than the facade or the router parameter of an enclosing group closure, an array that is not a literal, or an attribute that is not read has an unknown prefix:
 *   the routes inside are skipped, never placed at the outer path;
 * - a route is read in the positions that run it once and always (`route-context.ts`): under a condition it is `heuristic`, in a function or closure that no group runs it is not
 *   emitted. A routes file other than `routes/web.php` is loaded by code of another file with a prefix that this file does not show, so its routes are `heuristic`.
 * - the path of a route is the written path with a prefix in front: the `prefix()` calls above the verb (outermost first), then the registrar's, then the groups';
 * - a verb and path registered twice give the later route (the route collection keeps one route per verb and uri); both are kept, as `heuristic`, when the replacement is not sure.
 * Not read, and warned or listed in `unsupportedConstructs`: routes built in loops, files loaded by a group, receivers other than the facade and the group router, `singleton`.
 */
import { codeChild, codeChildCount } from "../extras.js";
import { boundedName } from "../names.js";
import type { RouteDecl, TreeCursorLike, TreeNodeLike } from "../types.js";
import { enterBootstrap } from "./laravel-boot.js";
import { argument, classConstant, joinPath, methodName, positionalArguments, stringList } from "./route-args.js";
import { isNeutralRouteCall, planChain, rangeKey } from "./route-chain.js";
import { readHandler, type HandlerResult, type HandlerScope } from "./route-handlers.js";
import { loadPathArgument, recordGroupLoad } from "./route-load-sites.js";
import { CONDITIONAL_REASON, isRoutesDirFile, isWebRoutesFile } from "./route-loads.js";
import { resourceRoutes } from "./route-resources.js";
import { warn, type ChainPlan, type PhpState, type RouteGroup } from "./state.js";
import { asciiUpper, literalString } from "./syntax.js";

const VERBS: ReadonlyMap<string, string> = new Map([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["options", "OPTIONS"],
  ["any", "ANY"],
  ["query", "QUERY"],
]);
/** The verbs a `match` list may name; HEAD is dropped (a GET route answers it). */
const MATCH_VERBS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "QUERY"]);
const QUERY_REASON = "the QUERY verb exists in Laravel 13 and later only";
const DUPLICATE_REASON = "the verb and path are registered more than once, and the later registration replaces the earlier one";
const VIEW_CONTROLLER = "\\Illuminate\\Routing\\ViewController";
const REDIRECT_CONTROLLER = "\\Illuminate\\Routing\\RedirectController";

/** A file of a `routes` directory other than `web.php` (`api.php`, `admin.php`, `auth.php`): a loader sets its prefix (`apiPrefix`, `Route::prefix('admin')->group(base_path(...))`) or loads it as a part of another file. */
export function isLoadedRoutesFile(path: string): boolean {
  return isRoutesDirFile(path) && !isWebRoutesFile(path);
}

/** Said of a routes file that no loader of the request loads (or when the loaders are not read): its routes have no known prefix, so they are not emitted. */
export const LOADED_FILE_WARNING = "the routes of a routes file other than routes/web.php take the prefix and the namespace of the code that loads it (bootstrap/app.php, a service provider or a route group), which is not in the request; they were skipped";

function currentGroup(state: PhpState): RouteGroup | undefined {
  return state.groups[state.groups.length - 1];
}

/** What the calls above a verb (`->name('x')->prefix('p')`) add: the prefixes outermost first, whether a call may change the route, and whether a domain is set. */
function readAbove(plan: ChainPlan): { prefixes: string[]; unknown: boolean; domain: boolean } {
  const found = { prefixes: [] as string[], unknown: false, domain: false };
  for (const call of plan.above) {
    const name = methodName(call);
    if (name === "prefix") {
      const value = literalString(argument(call, 0));
      if (value === undefined) found.unknown = true;
      else found.prefixes.unshift(value);
    } else if (name === "domain") found.domain = true;
    else if (!isNeutralRouteCall(name)) found.unknown = true;
  }
  return found;
}

function handlerScope(plan: ChainPlan, group: RouteGroup | undefined): HandlerScope {
  return {
    controller: plan.registrar.controller ?? group?.controller,
    namespace: plan.registrar.namespace ?? group?.namespace,
    // A registrar `controller` without a group gives the route action a `controller` attribute next to a string `uses`, which Laravel rejects ("Invalid route action"): a string handler is not read.
    unknown: plan.registrar.handlerUnknown || group?.handlerUnknown === true || plan.registrar.controller !== undefined,
  };
}

/** One route of a call: its verb, its path as written, its handler and, when it is not sure, why. */
interface Registration {
  readonly verb: string;
  readonly path: string;
  readonly handler: HandlerResult;
  readonly doubt?: string;
}

function frameworkHandler(typeName: string): HandlerResult {
  return { kind: "handler", handler: { kind: "member", typeName, member: "__invoke" } };
}

function verbRegistration(state: PhpState, verb: string, args: readonly TreeNodeLike[], scope: HandlerScope): Registration[] | undefined {
  const path = literalString(args[0] ?? null);
  if (path === undefined) return undefined;
  return [{ verb, path, handler: readHandler(state, args[1] ?? null, scope), ...(verb === "QUERY" ? { doubt: QUERY_REASON } : {}) }];
}

function matchRegistration(state: PhpState, args: readonly TreeNodeLike[], scope: HandlerScope): Registration[] | undefined {
  const listed = stringList(args[0] ?? null);
  const path = literalString(args[1] ?? null);
  if (listed === undefined || path === undefined || listed.length === 0) return undefined;
  const verbs = [...new Set(listed.map(asciiUpper))];
  if (!verbs.every((one) => MATCH_VERBS.has(one))) return undefined;
  const handler = readHandler(state, args[2] ?? null, scope);
  return verbs.filter((one) => one !== "HEAD").map((one) => ({ verb: one, path, handler, ...(one === "QUERY" ? { doubt: QUERY_REASON } : {}) }));
}

/** The routes one verb-like call registers, or `undefined` when its arguments are not read. */
function registrationsOf(state: PhpState, node: TreeNodeLike, plan: ChainPlan, scope: HandlerScope): Registration[] | undefined {
  const args = positionalArguments(node);
  if (args === undefined) return undefined;
  const verb = VERBS.get(plan.name);
  if (verb !== undefined) return verbRegistration(state, verb, args, scope);
  if (plan.name === "match") return matchRegistration(state, args, scope);
  if (plan.name === "view" || plan.name === "redirect" || plan.name === "permanentredirect") {
    const path = literalString(args[0] ?? null);
    if (path === undefined) return undefined;
    const view = plan.name === "view";
    // The verbs of a redirect depend on the version (13 adds QUERY), so a redirect is not sure; a view is a GET route.
    return [{ verb: view ? "GET" : "ANY", path, handler: frameworkHandler(view ? VIEW_CONTROLLER : REDIRECT_CONTROLLER), ...(view ? {} : { doubt: QUERY_REASON }) }];
  }
  if (plan.name === "fallback") return [{ verb: "GET", path: "{fallbackPlaceholder}", handler: readHandler(state, args[0] ?? null, scope) }];
  return undefined;
}

/** The routes of a resource call; the action of each is the method of the controller (a group namespace that is not in front of the controller makes the class a different one). */
function resourceRegistrations(state: PhpState, node: TreeNodeLike, plan: ChainPlan, scope: HandlerScope): Registration[] | undefined {
  const routes = resourceRoutes(state, node, plan.name, plan.above);
  if (routes === undefined) return undefined;
  return routes.map((route) => {
    const owned = scope.namespace === undefined || route.controller.startsWith(scope.namespace);
    const handler: HandlerResult =
      scope.unknown || !owned
        ? { kind: "unsupported" }
        : { kind: "handler", handler: { kind: "member", typeName: `\\${route.controller}`, member: boundedName(route.action) } };
    return { verb: route.verb, path: route.uri, handler };
  });
}

function registerRoutes(state: PhpState, node: TreeNodeLike, plan: ChainPlan): void {
  const line = node.startPosition.row + 1;
  if (plan.context === "unknown") {
    warn(state, `line ${line}: the route is written where it is not known to run (in a function, or in a closure that no route group runs); the route was skipped`);
    return;
  }
  const group = currentGroup(state);
  const resource = plan.name.includes("resource");
  const above = resource ? { prefixes: [], unknown: false, domain: false } : readAbove(plan);
  if (group?.unknownPrefix === true || plan.registrar.unknown || above.unknown) {
    warn(state, `line ${line}: a route prefix is not a string literal, or a call of the chain is not read; the route was skipped`);
    return;
  }
  const scope = handlerScope(plan, group);
  const found = resource ? resourceRegistrations(state, node, plan, scope) : registrationsOf(state, node, plan, scope);
  if (found === undefined || found.length === 0) {
    const first = positionalArguments(node)?.[0] ?? null;
    const pathUnread = !resource && plan.name !== "fallback" && plan.name !== "match" && literalString(first) === undefined;
    warn(state, pathUnread ? `line ${line}: route path is not a string literal; the route was skipped` : `line ${line}: the arguments of the route call are not read (a named or unpacked argument, or a value that is not a literal); the route was skipped`);
    return;
  }
  const doubt = plan.context === "conditional" ? CONDITIONAL_REASON : undefined;
  for (const registration of found) {
    if (registration.handler.kind === "unsupported") {
      warn(state, `line ${line}: the route handler has a form that is not read; the route was skipped`);
      continue;
    }
    const reason = doubt ?? registration.doubt;
    const route: RouteDecl = {
      verb: registration.verb,
      path: joinPath([...above.prefixes, plan.registrar.prefix ?? "", group?.prefix ?? "", registration.path]),
      ...(registration.handler.kind === "handler" ? { handler: registration.handler.handler } : {}),
      framework: "laravel",
      classification: plan.classification === "verified" && reason === undefined ? "verified" : "heuristic",
      ...(reason === undefined ? {} : { doubt: reason }),
      line,
      endLine: node.endPosition.row + 1,
    };
    state.routes.push(route);
    const domain = plan.registrar.domain || above.domain || group?.domain === true;
    if (domain) state.domainRoutes.add(route);
    state.extras.push({
      route,
      ...(registration.handler.kind === "handler" && registration.handler.uses !== undefined ? { uses: registration.handler.uses } : {}),
      ...(scope.namespace === undefined ? {} : { namespace: scope.namespace }),
      namespaceAbsolute: plan.registrar.namespace === undefined ? group?.namespaceAbsolute === true : plan.registrar.namespace.startsWith("\\"),
      domain,
    });
  }
}

/** The closure argument that holds the routes of a group call, when it is written in the call. */
function closureOf(node: TreeNodeLike, plan: ChainPlan): TreeNodeLike | undefined {
  const closure = positionalArguments(node)?.[plan.bare ? 1 : 0];
  return closure?.type === "anonymous_function" ? closure : undefined;
}

/** The name of the first parameter of a closure (`$router`), which Laravel binds to the router. */
function firstParameter(closure: TreeNodeLike): string | undefined {
  const list = closure.childForFieldName("parameters");
  const first = list === null ? null : codeChild(list, 0);
  const name = first?.childForFieldName("name");
  return name === null || name === undefined ? undefined : name.text.replace(/\s+/gu, "");
}

/** What the array of `Route::group([...], fn)` sets: `null` for a key whose value is not read, `undefined` for a key the array does not have. */
interface GroupArray {
  prefix: string | null | undefined;
  namespace: string | null | undefined;
  controller: string | null | undefined;
  domain: boolean;
}

const UNKNOWN_ARRAY: GroupArray = { prefix: null, namespace: null, controller: null, domain: true };

function readGroupArray(state: PhpState, node: TreeNodeLike | null): GroupArray {
  if (node === null || node.type !== "array_creation_expression") return UNKNOWN_ARRAY;
  const found: GroupArray = { prefix: undefined, namespace: undefined, controller: undefined, domain: false };
  const count = codeChildCount(node);
  if (count > 64) return UNKNOWN_ARRAY;
  for (let index = 0; index < count; index += 1) {
    const element = codeChild(node, index);
    if (element === null || element.type !== "array_element_initializer") return UNKNOWN_ARRAY;
    const parts = codeChildCount(element);
    const first = codeChild(element, 0);
    if (first === null || parts > 2) return UNKNOWN_ARRAY;
    // A value without a key has an integer key; a spread element may bring any key.
    if (parts === 1) {
      if (first.type === "variadic_unpacking") return UNKNOWN_ARRAY;
      continue;
    }
    const key = literalString(first);
    if (key === undefined) {
      if (first.type === "integer" || first.type === "float") continue;
      return UNKNOWN_ARRAY;
    }
    const value = codeChild(element, 1);
    if (key === "prefix") found.prefix = literalString(value) ?? null;
    else if (key === "namespace") found.namespace = literalString(value) ?? null;
    else if (key === "controller") found.controller = classConstant(state, value) ?? null;
    else if (key === "domain") found.domain = true;
  }
  return found;
}

/** `RouteGroup::formatNamespace`: a relative namespace is put behind the one of the group around it, an absolute one replaces it. */
function mergeNamespace(outer: string | undefined, own: string | undefined): string | undefined {
  if (own === undefined) return outer;
  const trimmed = own.replace(/^\\+|\\+$/gu, "");
  return outer !== undefined && !own.startsWith("\\") ? `${outer}\\${trimmed}` : trimmed;
}

function enterGroup(state: PhpState, node: TreeNodeLike, plan: ChainPlan, depth: number): void {
  const parent = currentGroup(state);
  const array = plan.bare ? readGroupArray(state, argument(node, 0)) : undefined;
  const closure = closureOf(node, plan);
  const prefixUnknown = plan.registrar.unknown || parent?.unknownPrefix === true || array?.prefix === null;
  const unknown = plan.context === "unknown" || prefixUnknown;
  const prefix = joinPath([parent?.prefix ?? "", plan.registrar.prefix ?? "", array?.prefix ?? ""]);
  const handlerUnknown = parent?.handlerUnknown === true || plan.registrar.handlerUnknown || array?.namespace === null || array?.controller === null;
  const line = node.startPosition.row + 1;
  const controller = array?.controller ?? plan.registrar.controller ?? parent?.controller;
  const ownNamespace = array?.namespace ?? plan.registrar.namespace;
  const namespace = mergeNamespace(parent?.namespace, ownNamespace);
  const namespaceAbsolute = parent?.namespaceAbsolute === true || (typeof ownNamespace === "string" && ownNamespace.startsWith("\\"));
  const loaded = closure === undefined ? loadPathArgument(node, plan) : undefined;
  if (loaded !== undefined) {
    // The routes of the group are in a file: the file takes the group's prefix and namespace, so no group is opened, and the step that joins the files is told about the load.
    recordGroupLoad(state, node, plan, loaded, { prefix, unknown: prefixUnknown, handlerUnknown: handlerUnknown || controller !== undefined, namespace, namespaceAbsolute });
    return;
  }
  if (unknown && parent?.unknownPrefix !== true) warn(state, `line ${line}: a route group prefix is not a string literal, or the group is not read; the routes inside were skipped`);
  if (closure === undefined && !unknown) warn(state, `line ${line}: the routes of a route group are not a closure written in the call (a variable, an arrow function or a path that is not read); they were not placed`);
  const routerVar = closure === undefined ? undefined : firstParameter(closure);
  state.groups.push({
    prefix,
    unknownPrefix: unknown,
    ...(controller === undefined ? {} : { controller }),
    ...(namespace === undefined ? {} : { namespace }),
    namespaceAbsolute,
    handlerUnknown,
    ...(closure === undefined ? {} : { closureAt: closure.startIndex }),
    context: plan.context,
    classification: plan.classification,
    ...(routerVar === undefined ? {} : { routerVar }),
    domain: parent?.domain === true || plan.registrar.domain || array?.domain === true,
  });
  state.leaves.push({ depth, run: () => void state.groups.pop() });
}

/** A `group` that is not reached through the router (`$other->group(...)`, `app('router')->group(...)`): the prefix of its routes is not known. */
function enterUnknownGroup(state: PhpState, node: TreeNodeLike, plan: ChainPlan, depth: number): void {
  const parent = currentGroup(state);
  if (parent?.unknownPrefix !== true) warn(state, `line ${node.startPosition.row + 1}: a route group that is not reached through the Route facade has a prefix that is not known; the routes inside were skipped`);
  const closure = positionalArguments(node)?.find((item) => item.type === "anonymous_function");
  state.groups.push({
    prefix: parent?.prefix ?? "",
    unknownPrefix: true,
    ...(parent?.controller === undefined ? {} : { controller: parent.controller }),
    namespaceAbsolute: false,
    handlerUnknown: true,
    ...(closure === undefined ? {} : { closureAt: closure.startIndex }),
    context: plan.context,
    classification: "heuristic",
    domain: parent?.domain === true,
  });
  state.leaves.push({ depth, run: () => void state.groups.pop() });
}

/** Called for every static and instance call: reads the chain it tops, and registers a Laravel route or opens a route group at the call that ends the chain. */
export function enterRoute(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const parent = state.kinds[depth - 1];
  // The outer call of a chain is entered first and reads the whole chain; the calls inside it are links of that chain.
  if (parent !== "member_call_expression" && parent !== "nullsafe_member_call_expression") planChain(state, node, depth);
  const plan = state.plans.get(rangeKey(node));
  if (plan === undefined) {
    enterBootstrap(state, node);
    return;
  }
  state.plans.delete(rangeKey(node));
  if (plan.foreign) enterUnknownGroup(state, node, plan, depth);
  else if (plan.name === "group") enterGroup(state, node, plan, depth);
  else registerRoutes(state, node, plan);
}

/**
 * Settles the routes of a file when the walk ends. A verb and path registered twice give the later route, so the earlier one is dropped when both are sure; when either is not sure
 * (a condition, a domain, a doubt) both stay as `heuristic`. `any` registers every verb, so an `any` and a verb route on one path replace each other for that verb only: both stay.
 */
export function settleRoutes(state: PhpState): void {
  const settled = settle(state.routes, state.domainRoutes);
  state.routes.splice(0, state.routes.length, ...settled);
}

/** The routes of a file once a verb and path that are registered twice are settled (see `settleRoutes`). */
export function settle(routes: readonly RouteDecl[], domainRoutes: ReadonlySet<RouteDecl>): RouteDecl[] {
  const byKey = new Map<string, number>();
  const byPath = new Map<string, Set<string>>();
  const doubtful = new Set<number>();
  const dropped = new Set<number>();
  routes.forEach((route, index) => {
    if (route.framework !== "laravel") return;
    const key = `${route.verb} ${route.path}`;
    const earlier = byKey.get(key);
    if (earlier !== undefined) {
      const first = routes[earlier] as RouteDecl;
      const sure = first.doubt === undefined && route.doubt === undefined && !domainRoutes.has(first) && !domainRoutes.has(route);
      if (sure) dropped.add(earlier);
      else {
        doubtful.add(earlier);
        doubtful.add(index);
      }
    }
    byKey.set(key, index);
    const verbs = byPath.get(route.path) ?? new Set<string>();
    verbs.add(route.verb);
    byPath.set(route.path, verbs);
  });
  routes.forEach((route, index) => {
    const verbs = byPath.get(route.path);
    if (route.framework === "laravel" && verbs !== undefined && verbs.size > 1 && verbs.has("ANY")) doubtful.add(index);
  });
  return routes
    .map((route, index) => (doubtful.has(index) && route.classification === "verified" ? { ...route, classification: "heuristic" as const, doubt: DUPLICATE_REASON } : route))
    .filter((_route, index) => !dropped.has(index));
}
