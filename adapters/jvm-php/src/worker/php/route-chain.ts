/**
 * The read of a Laravel route call chain: `Route::middleware('auth')->prefix('api')->get('/x', ...)->name('x')->prefix('v1')`. The chain is read once, from its top (the outer call
 * is entered first), and kept by the start of its terminal call, the call that registers the route or opens the group.
 *
 * - The calls below the terminal are the calls of a `RouteRegistrar`. Its attributes are read by `__call`, which compares the written name with the names it knows byte by byte
 *   (`Route::PREFIX('p')` throws), so an attribute is read only when it is written in its exact spelling; the verbs of a registrar are the same (`->GET()` throws). A name that is
 *   not an attribute may be a macro or an error: the route is not placed. `prefix` is a registrar attribute set once (the last one wins), `controller` and `namespace` too.
 * - The calls above the terminal are calls of the route object (`Illuminate\Routing\Route`), whose method names are PHP method names (case-insensitive). Only the neutral ones
 *   change neither path, verb nor handler; `prefix` puts a prefix in front of the whole path.
 * - The receiver of the chain is the facade, or `$router` in a route group closure that takes it as its first parameter (Laravel passes the router to a group closure).
 */
import type { TreeNodeLike } from "../types.js";
import { identify } from "./attributes.js";
import { enclosingGroup, contextAt } from "./route-context.js";
import { classConstant, argument, methodName, writtenMethod } from "./route-args.js";
import { warn, type PhpState, type Registrar, type RouteGroup } from "./state.js";
import { asciiLower, compact, literalString } from "./syntax.js";

const FACADES: readonly string[] = ["Illuminate\\Support\\Facades\\Route"];
/** The most registrar attributes (calls below the terminal) that are followed. */
const MAX_CHAIN = 32;
/** The most calls of one chain that are walked: the calls above the terminal are only checked to be neutral, so a long run of `->name()` costs one pass. */
const MAX_WALK = 10_000;

/** The methods that register routes or open a group when called on the facade or the router (PHP method names: any case). */
const ROUTER_TERMINALS: ReadonlySet<string> = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "query",
  "any",
  "match",
  "group",
  "resource",
  "apiresource",
  "resources",
  "apiresources",
  "singleton",
  "apisingleton",
  "view",
  "redirect",
  "permanentredirect",
  "fallback",
]);

/** The methods a `RouteRegistrar` has itself (`group`, `resource`, ... and the constraint helpers): PHP method names, any case. */
const REGISTRAR_METHODS: ReadonlySet<string> = new Set([
  "group",
  "resource",
  "apiresource",
  "singleton",
  "apisingleton",
  "match",
  "wherenumber",
  "wherealpha",
  "wherealphanumeric",
  "whereuuid",
  "whereulid",
  "wherein",
]);

/** The verbs a `RouteRegistrar` forwards (`$passthru`): compared with `in_array`, so in their exact spelling. */
const PASSTHRU: ReadonlySet<string> = new Set(["get", "post", "put", "patch", "delete", "options", "query", "any"]);

/** The attributes of a `RouteRegistrar` that change neither path, verb nor handler, in their exact spelling. */
const NEUTRAL_ATTRIBUTES: ReadonlySet<string> = new Set(["as", "can", "middleware", "missing", "name", "scopeBindings", "where", "withoutMiddleware", "withoutScopedBindings"]);

/** The calls of a route object that change neither path, verb nor handler (`Illuminate\Routing\Route`; lower-cased: a PHP method name is not case-sensitive). */
const NEUTRAL_ROUTE_CALLS: ReadonlySet<string> = new Set([
  "name",
  "as",
  "middleware",
  "withoutmiddleware",
  "where",
  "wherenumber",
  "wherealpha",
  "wherealphanumeric",
  "whereuuid",
  "whereulid",
  "wherein",
  "domain",
  "can",
  "scopebindings",
  "withoutscopedbindings",
  "withtrashed",
  "withouttrashed",
  "missing",
  "defaults",
  "withoutbindings",
  "block",
]);

/** The calls above a resource registration that change neither path nor handler (`PendingResourceRegistration`). */
const NEUTRAL_RESOURCE_CALLS: ReadonlySet<string> = new Set(["names", "name", "middleware", "withoutmiddleware", "where", "missing", "withtrashed", "scoped", "can"]);

function facadeClassification(state: PhpState, scope: TreeNodeLike): "verified" | "heuristic" | undefined {
  if (scope.type !== "name" && scope.type !== "qualified_name") return undefined;
  const written = compact(scope.text);
  // The global alias `Route` of every Laravel application (`Facade::defaultAliases()`), written with or without a leading backslash.
  if (asciiLower(written) === "\\route") return "heuristic";
  return identify(state, written, FACADES, { globalAlias: true });
}

/** The calls of a chain from the bottom (the call on the receiver) to the top, and the receiver. */
interface Calls {
  readonly calls: readonly TreeNodeLike[];
  /** The facade name (`Route`), or the receiver of a member call (`$router`, `app('router')`). */
  readonly receiver: TreeNodeLike;
  readonly scoped: boolean;
}

function readCalls(state: PhpState, top: TreeNodeLike): Calls | undefined {
  const calls: TreeNodeLike[] = [];
  let current: TreeNodeLike | null = top;
  for (let hops = 0; current !== null && hops <= MAX_WALK; hops += 1) {
    if (current.type === "scoped_call_expression") {
      const scope = current.childForFieldName("scope");
      calls.push(current);
      return scope === null ? undefined : { calls: calls.reverse(), receiver: scope, scoped: true };
    }
    if (current.type !== "member_call_expression" && current.type !== "nullsafe_member_call_expression") return undefined;
    calls.push(current);
    const object: TreeNodeLike | null = current.childForFieldName("object");
    if (object === null) return undefined;
    if (object.type !== "member_call_expression" && object.type !== "nullsafe_member_call_expression" && object.type !== "scoped_call_expression") {
      return { calls: calls.reverse(), receiver: object, scoped: false };
    }
    current = object;
  }
  // A chain that goes on past the links that are followed may start at the facade: the route is not read, and that is said (never a route that is silently absent).
  if (current !== null) warn(state, `line ${top.startPosition.row + 1}: a call chain of more than ${MAX_WALK} links was not followed to its start, so a route in it was not read`);
  return undefined;
}

/** The key of a node among the nodes of a file: nodes that start at the same character (the calls of a chain) end at different ones. */
export function rangeKey(node: TreeNodeLike): string {
  return `${String(node.startIndex)}:${String(node.endIndex)}`;
}

function newRegistrar(): Registrar {
  return { prefix: undefined, controller: undefined, namespace: undefined, unknown: false, handlerUnknown: false, domain: false };
}

/** Applies one registrar call (below the terminal) to the registrar; the written name is compared as the framework compares it, byte by byte. */
function applyRegistrarCall(state: PhpState, call: TreeNodeLike, into: Registrar): void {
  const written = writtenMethod(call);
  if (written === undefined) {
    into.unknown = true;
    return;
  }
  if (written === "prefix") {
    const value = literalString(argument(call, 0));
    if (value === undefined) into.unknown = true;
    else into.prefix = value;
  } else if (written === "controller") {
    const name = classConstant(state, argument(call, 0));
    if (name === undefined) into.handlerUnknown = true;
    else into.controller = name;
  } else if (written === "namespace") {
    const value = literalString(argument(call, 0));
    if (value === undefined) into.handlerUnknown = true;
    else into.namespace = value;
  } else if (written === "domain") into.domain = true;
  else if (!NEUTRAL_ATTRIBUTES.has(written) && !REGISTRAR_METHODS.has(written.toLowerCase())) into.unknown = true;
}

/** True when the written name of a call is the terminal of a registrar chain in the spelling the registrar accepts. */
function registrarTerminal(written: string): boolean {
  return PASSTHRU.has(written) || REGISTRAR_METHODS.has(written.toLowerCase());
}

/**
 * Reads the chain whose top call the walk has just entered at `depth`, and keeps the plan under the start of its terminal call. Returns nothing for a chain that is not a route chain.
 * A chain that is not rooted in the router but holds a `group` call is a `foreign` plan: the routes inside its closure cannot be placed.
 */
export function planChain(state: PhpState, top: TreeNodeLike, depth: number): void {
  const read = readCalls(state, top);
  if (read === undefined) return;
  const router = read.scoped ? undefined : receiverGroup(state, read.receiver, depth);
  let classification: "verified" | "heuristic" | undefined;
  if (read.scoped) classification = facadeClassification(state, read.receiver);
  else if (router !== undefined) classification = router.classification;
  const rooted = classification !== undefined;
  const terminalAt = read.calls.findIndex((call, index) => {
    const name = methodName(call);
    if (name === undefined) return false;
    return rooted ? ROUTER_TERMINALS.has(name) && (index === 0 || registrarTerminal(writtenMethod(call) ?? "")) : name === "group";
  });
  if (terminalAt < 0) return;
  if (terminalAt > MAX_CHAIN) {
    warn(state, `line ${top.startPosition.row + 1}: a call chain of more than ${MAX_CHAIN} links before the route call was not followed, so the route was not read`);
    return;
  }
  const terminal = read.calls[terminalAt] as TreeNodeLike;
  // `Other::group(...)` is a static call of some other class: not the router, and not a closure that holds routes of it.
  if (!rooted && read.scoped) return;
  const registrar = newRegistrar();
  for (let index = 0; index < terminalAt; index += 1) {
    applyRegistrarCall(state, read.calls[index] as TreeNodeLike, registrar);
  }
  const above = read.calls.slice(terminalAt + 1);
  state.plans.set(rangeKey(terminal), {
    terminal,
    name: methodName(terminal) ?? "",
    classification: classification ?? "heuristic",
    registrar,
    above,
    context: contextAt(state, depth),
    depth,
    foreign: !rooted,
    bare: terminalAt === 0,
  });
}

/** The group whose closure holds the statement at `depth`, when `receiver` is the `$router` parameter of its closure. */
function receiverGroup(state: PhpState, receiver: TreeNodeLike, depth: number): RouteGroup | undefined {
  if (receiver.type !== "variable_name") return undefined;
  const group = enclosingGroup(state, depth);
  return group?.routerVar !== undefined && group.routerVar === compact(receiver.text) && !group.unknownPrefix ? group : undefined;
}

/** Names of the calls above a route that are read as neutral for a route object or a resource registration. */
export function isNeutralRouteCall(name: string | undefined): boolean {
  return name !== undefined && NEUTRAL_ROUTE_CALLS.has(name);
}

export function isNeutralResourceCall(name: string | undefined): boolean {
  return name !== undefined && NEUTRAL_RESOURCE_CALLS.has(name);
}
