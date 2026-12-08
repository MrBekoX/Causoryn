/**
 * Laravel routes: `Route::get('/users', [UserController::class, 'index'])` and the chains and groups
 * around it. The `Route` facade is verified when an import (or the full name) proves it, heuristic
 * when only the simple name `Route` is written, and ignored when `Route` stands for another class.
 *
 * Read from the parse tree, never from text, so routes in comments, strings and heredocs do not
 * exist. Chains are followed at most `MAX_CHAIN` links down, so a very long chain costs a constant
 * amount per call.
 *
 * Supported: the verbs `get post put patch delete options any`; handlers `[X::class, 'm']`,
 * `X::class` (invokable), `'X@m'` and, inside `Route::controller(X::class)->group`, `'m'`; closures
 * and arrow functions (an Endpoint without a handler); `prefix('p')` and `Route::group(['prefix' =>
 * 'p'], ...)` groups, nested groups added up. Not supported: `match`, `view`, `redirect`,
 * `fallback`, `resource`, groups loaded from other files, routes built in loops.
 *
 * What changes the path of a route, and how it is read. A modifier of a chain is `prefix` (read: `Illuminate\Routing\Route::prefix` rewrites the URI as
 * `rtrim($prefix, '/') . '/' . ltrim($uri, '/')`, so a prefix written on the route is outside the one of its group), `controller` (read), or one of the modifiers that change
 * neither path, verb nor handler (`NEUTRAL_MODIFIERS`). Any other call in a chain (`setUri`, `uses`, a macro, a method of a class that is not the router) may change them: the
 * path is unknown, the route is not emitted, with a warning. The chain is read both ways from the verb: below it (`Route::prefix('a')->get(...)`) and above it
 * (`Route::get(...)->prefix('a')`). A group that is not reached through the facade (`$router->group(...)`, `app('router')->prefix('v2')->group(...)`) has a prefix that is not known:
 * the routes inside it are skipped, never placed at the outer path.
 */
import { boundedName, boundedQualifiedName } from "../names.js";
import type { RouteDecl, RouteHandler, TreeCursorLike, TreeNodeLike } from "../types.js";
import { identify } from "./attributes.js";
import { warn, type PhpState, type RouteGroup } from "./state.js";
import { compact, literalString, writtenName } from "./syntax.js";
import { codeChild, codeChildCount } from "../extras.js";

const FACADES: readonly string[] = ["Illuminate\\Support\\Facades\\Route"];
const VERBS: ReadonlyMap<string, string> = new Map([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["options", "OPTIONS"],
  ["any", "ANY"],
]);
const MAX_CHAIN = 32;
/**
 * The calls of a route chain that change neither the path, the verb nor the handler of the route (the Laravel 11 router: `Illuminate\Routing\Route`, `RouteRegistrar`). Names are
 * lower-cased (a PHP method name is not case-sensitive).
 */
const NEUTRAL_MODIFIERS: ReadonlySet<string> = new Set([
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
/** Elements of a group array that are read (`['prefix' => ..., 'middleware' => ...]`); a longer array is unknown (`arrayPrefix`). */
const MAX_ARRAY_ELEMENTS = 64;

interface Chain {
  /** The `Route::method()` call at the bottom of the chain. */
  readonly root: TreeNodeLike;
  /** Member calls above the root, topmost first (the node that was asked about comes first). */
  readonly members: readonly TreeNodeLike[];
  readonly classification: "verified" | "heuristic";
}

/** What the modifiers of a chain (`prefix`, `controller`, ...) add. */
interface Modifiers {
  prefix: string;
  unknown: boolean;
  controller: string | undefined;
}

function facadeClassification(state: PhpState, scope: TreeNodeLike): "verified" | "heuristic" | undefined {
  if (scope.type !== "name" && scope.type !== "qualified_name") return undefined;
  const written = compact(scope.text);
  const found = identify(state, written, FACADES);
  if (found !== undefined) return found;
  // The global alias `\Route` that Laravel applications register in their configuration.
  return written === "\\Route" ? "heuristic" : undefined;
}

function readChain(state: PhpState, top: TreeNodeLike, quiet = false): Chain | undefined {
  const members: TreeNodeLike[] = [];
  let current: TreeNodeLike | null = top;
  for (let hops = 0; current !== null && hops <= MAX_CHAIN; hops += 1) {
    if (current.type === "scoped_call_expression") {
      const scope: TreeNodeLike | null = current.childForFieldName("scope");
      const classification = scope === null ? undefined : facadeClassification(state, scope);
      return classification === undefined ? undefined : { root: current, members, classification };
    }
    if (current.type !== "member_call_expression" && current.type !== "nullsafe_member_call_expression") return undefined;
    members.push(current);
    current = current.childForFieldName("object");
  }
  // A chain that goes on past the links that are followed may start at the facade: the route is not read, and that is said (never a route that is silently absent).
  if (current !== null && !quiet) warn(state, `line ${top.startPosition.row + 1}: a call chain of more than ${MAX_CHAIN} links was not followed to its start, so a route in it was not read`);
  return undefined;
}

function methodName(node: TreeNodeLike): string | undefined {
  const name = node.childForFieldName("name");
  return name?.type === "name" ? name.text.toLowerCase() : undefined;
}

/** The value of argument `index` of a call (`null` for a missing argument or the first-class callable syntax). */
function argument(node: TreeNodeLike, index: number): TreeNodeLike | null {
  const list = node.childForFieldName("arguments");
  const item = list === null ? null : codeChild(list, index);
  if (item === null || item.type !== "argument") return null;
  return item.childForFieldName("name") === null ? codeChild(item, 0) : codeChild(item, 1);
}

function trimSlashes(text: string): string {
  return text.replace(/^\/+/u, "").replace(/\/+$/u, "");
}

function joinPath(parts: readonly string[]): string {
  const segments = parts.map(trimSlashes).filter((part) => part !== "");
  return `/${segments.join("/")}`;
}

/** The class written in `X::class`, or `undefined` for any other expression. */
function classConstant(state: PhpState, node: TreeNodeLike | null): string | undefined {
  if (node === null || node.type !== "class_constant_access_expression" || codeChildCount(node) !== 2) return undefined;
  const owner = codeChild(node, 0);
  if (owner === null || codeChild(node, 1)?.text !== "class") return undefined;
  if (owner.type !== "name" && owner.type !== "qualified_name" && owner.type !== "relative_name") return undefined;
  return writtenName(owner, state.namespace);
}

function applyModifier(state: PhpState, call: TreeNodeLike, into: Modifiers): void {
  const name = methodName(call);
  if (name === "prefix") {
    const value = literalString(argument(call, 0));
    if (value === undefined) into.unknown = true;
    else into.prefix = joinPath([into.prefix, value]);
  } else if (name === "controller") {
    into.controller = classConstant(state, argument(call, 0)) ?? into.controller;
  } else if (name === undefined || (!NEUTRAL_MODIFIERS.has(name) && !VERBS.has(name) && name !== "group")) {
    // A call that may change the path or the handler and is not read: the route is not placed.
    into.unknown = true;
  }
}

/** Modifiers of a chain: the root call and the member calls below the topmost one (the verb or `group`). */
function modifiersOf(state: PhpState, chain: Chain): Modifiers {
  const found: Modifiers = { prefix: "", unknown: false, controller: undefined };
  applyModifier(state, chain.root, found);
  for (let index = chain.members.length - 1; index >= 1; index -= 1) {
    applyModifier(state, chain.members[index] as TreeNodeLike, found);
  }
  return found;
}

/** `'App\Controller@method'` strings are absolute class names, whatever namespace the routes file has. */
function absolute(name: string): string {
  return boundedQualifiedName(name.startsWith("\\") ? name : `\\${name}`);
}

type HandlerResult = { readonly kind: "none" } | { readonly kind: "handler"; readonly handler: RouteHandler } | { readonly kind: "unsupported" };

function readHandler(state: PhpState, node: TreeNodeLike | null, controller: string | undefined): HandlerResult {
  if (node === null) return { kind: "unsupported" };
  if (node.type === "anonymous_function" || node.type === "arrow_function") return { kind: "none" };
  const invokable = classConstant(state, node);
  if (invokable !== undefined) return { kind: "handler", handler: { kind: "member", typeName: invokable, member: "__invoke" } };
  if (node.type === "array_creation_expression" && codeChildCount(node) === 2) {
    const first = codeChild(node, 0);
    const second = codeChild(node, 1);
    const owner = first !== null && codeChildCount(first) === 1 ? codeChild(first, 0) : null;
    const member = second !== null && codeChildCount(second) === 1 ? literalString(codeChild(second, 0)) : undefined;
    const literalOwner = owner === null ? undefined : literalString(owner);
    const typeName = classConstant(state, owner) ?? (literalOwner === undefined ? undefined : absolute(literalOwner));
    if (typeName !== undefined && member !== undefined) {
      return { kind: "handler", handler: { kind: "member", typeName, member: boundedName(member) } };
    }
    return { kind: "unsupported" };
  }
  const text = literalString(node);
  if (text === undefined) return { kind: "unsupported" };
  const at = text.indexOf("@");
  if (at > 0 && at < text.length - 1) {
    return { kind: "handler", handler: { kind: "member", typeName: absolute(text.slice(0, at)), member: boundedName(text.slice(at + 1)) } };
  }
  if (controller !== undefined && at < 0) {
    return { kind: "handler", handler: { kind: "member", typeName: controller, member: boundedName(text) } };
  }
  return text === "" || at >= 0
    ? { kind: "unsupported" }
    : { kind: "handler", handler: { kind: "member", typeName: absolute(text), member: "__invoke" } };
}

function currentGroup(state: PhpState): RouteGroup | undefined {
  return state.groups[state.groups.length - 1];
}

function registerVerb(state: PhpState, node: TreeNodeLike, chain: Chain, verb: string): void {
  const line = node.startPosition.row + 1;
  const group = currentGroup(state);
  const own = modifiersOf(state, chain);
  const above = state.aboveVerbs.get(nodeKey(node));
  state.aboveVerbs.delete(nodeKey(node));
  const path = literalString(argument(node, 0));
  if (path === undefined) {
    warn(state, `line ${line}: route path is not a string literal; the route was skipped`);
    return;
  }
  if (group?.unknownPrefix === true || own.unknown || above?.unknown === true) {
    warn(state, `line ${line}: a route prefix is not a string literal; the route was skipped`);
    return;
  }
  const handler = readHandler(state, argument(node, 1), own.controller ?? group?.controller);
  if (handler.kind === "unsupported") {
    warn(state, `line ${line}: the route handler has a form that is not read; the route was skipped`);
    return;
  }
  const route: RouteDecl = {
    verb,
    path: joinPath([...(above?.prefixes ?? []), group?.prefix ?? "", own.prefix, path]),
    ...(handler.kind === "handler" ? { handler: handler.handler } : {}),
    framework: "laravel",
    classification: chain.classification,
    line,
    endLine: node.endPosition.row + 1,
  };
  state.routes.push(route);
}

/**
 * The `prefix` of `Route::group(['prefix' => 'v1'], ...)`: `undefined` when the array literal was read completely and has no `prefix` key, `null` when it is unknown. Unknown is
 * every shape whose keys the worker cannot all read: an argument that is not an array literal (a variable, a call, `array_merge(...)`, `+`), a spread element (`...$more` may bring
 * a `prefix`), a key that is not a literal (`$k => ...` may be `'prefix'`), a prefix that is not a string literal, and more elements than are read or a scan window that ended before
 * the last element. A key written twice takes its last value, as an array does.
 */
function arrayPrefix(node: TreeNodeLike | null): string | undefined | null {
  if (node === null || node.type !== "array_creation_expression") return null;
  const count = codeChildCount(node);
  if (count > MAX_ARRAY_ELEMENTS) return null;
  let found: string | undefined;
  for (let index = 0; index < count; index += 1) {
    const element = codeChild(node, index);
    if (element === null || element.type !== "array_element_initializer") return null;
    const parts = codeChildCount(element);
    const first = codeChild(element, 0);
    if (first === null || parts > 2) return null;
    // A value without a key has an integer key; a spread element may bring any key.
    if (parts === 1) {
      if (first.type === "variadic_unpacking") return null;
      continue;
    }
    const key = literalString(first);
    if (key === undefined) {
      if (first.type === "integer" || first.type === "float") continue;
      return null;
    }
    if (key !== "prefix") continue;
    const value = literalString(codeChild(element, 1));
    if (value === undefined) return null;
    found = value;
  }
  return found;
}

function enterGroup(state: PhpState, node: TreeNodeLike, chain: Chain, depth: number): void {
  const parent = currentGroup(state);
  const own = modifiersOf(state, chain);
  let unknown = own.unknown || parent?.unknownPrefix === true;
  let prefix = joinPath([parent?.prefix ?? "", own.prefix]);
  if (chain.members.length === 0) {
    const fromArray = arrayPrefix(argument(node, 0));
    if (fromArray === null) unknown = true;
    else if (fromArray !== undefined) prefix = joinPath([prefix, fromArray]);
  }
  if (unknown && parent?.unknownPrefix !== true) {
    warn(state, `line ${node.startPosition.row + 1}: a route group prefix is not a string literal; the routes inside were skipped`);
  }
  const controller = own.controller ?? parent?.controller;
  state.groups.push({ prefix, unknownPrefix: unknown, ...(controller === undefined ? {} : { controller }) });
  state.leaves.push({ depth, run: () => void state.groups.pop() });
}

/** The key of a call node among the calls of a file. */
function nodeKey(node: TreeNodeLike): string {
  return `${String(node.startIndex)}:${String(node.endIndex)}`;
}

/**
 * A member call above a route verb (`Route::get('/u', ...)->prefix('api')`): the verb call is found below it, and what the call changes is kept for the verb (see `registerVerb`).
 * The outer call is entered before the verb call is, so the modifiers arrive outermost first, which is the order of the prefixes in the path (the last `prefix` applied comes first).
 */
function noteAboveVerb(state: PhpState, node: TreeNodeLike): void {
  // Quiet: the chain is read from every call above the verb, and the verb itself says when its chain is too long.
  const top = readChain(state, node, true);
  if (top === undefined) return;
  // The verb is the lowest call of the chain that has a verb name; the calls above it are the modifiers of the route.
  const calls = [...top.members, top.root];
  let verbAt = -1;
  for (let index = 0; index < calls.length; index += 1) {
    const name = methodName(calls[index] as TreeNodeLike);
    if (name !== undefined && VERBS.has(name)) {
      verbAt = index;
      break;
    }
  }
  // Only the call right above the verb notes it: every call above the verb is entered, and each one is a modifier of that verb.
  if (verbAt < 1) return;
  const verb = calls[verbAt] as TreeNodeLike;
  const key = nodeKey(verb);
  let above = state.aboveVerbs.get(key);
  if (above === undefined) state.aboveVerbs.set(key, (above = { prefixes: [], unknown: false }));
  // Only the topmost call of the chain is `node` for itself; a call between is noted when it is entered, so this call notes its own modifier only.
  const own: Modifiers = { prefix: "", unknown: false, controller: undefined };
  applyModifier(state, node, own);
  if (own.unknown) above.unknown = true;
  else if (own.prefix !== "") above.prefixes.push(own.prefix);
}

/** Called for every static and instance call: registers a Laravel route or opens a route group. */
export function enterRoute(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const name = methodName(node);
  if (name === undefined) return;
  const verb = VERBS.get(name);
  if (verb === undefined && name !== "group") {
    if (node.type !== "scoped_call_expression") noteAboveVerb(state, node);
    return;
  }
  const chain = readChain(state, node);
  if (chain === undefined) {
    // A `group` that is not reached through the facade (`$router->group(...)`, `app('router')->prefix('v2')->group(...)`): its prefix is not known, so the routes inside it are not placed.
    if (verb === undefined && node.type !== "scoped_call_expression") enterUnknownGroup(state, node, depth);
    return;
  }
  if (verb !== undefined) registerVerb(state, node, chain, verb);
  else enterGroup(state, node, chain, depth);
}

function enterUnknownGroup(state: PhpState, node: TreeNodeLike, depth: number): void {
  const parent = currentGroup(state);
  if (parent?.unknownPrefix !== true) warn(state, `line ${node.startPosition.row + 1}: a route group that is not reached through the Route facade has a prefix that is not known; the routes inside were skipped`);
  state.groups.push({ prefix: parent?.prefix ?? "", unknownPrefix: true, ...(parent?.controller === undefined ? {} : { controller: parent.controller }) });
  state.leaves.push({ depth, run: () => void state.groups.pop() });
}
