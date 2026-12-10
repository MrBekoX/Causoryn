/**
 * Routes. Ktor registrations (`routing { get("/p") { } }`, nested `route("/p") { }`)
 * give an `Endpoint` node but no handler link: the handler is an anonymous lambda, and a handler that
 * cannot be proven is never invented. Only literal paths are modelled.
 */
import { joinRoutePaths } from "../common/annotation-evidence.js";
import type { ImportDecl, TreeNodeLike } from "../types.js";
import { literalText } from "./annotations.js";
import type { KotlinState, RouteScope } from "./state.js";
import { endLine, kids, kidsScan, startLine } from "./shapes.js";

const KTOR_VERBS: ReadonlySet<string> = new Set(["get", "post", "put", "delete", "patch", "head", "options"]);
/** Longest composed route path; nested `route` blocks cannot grow a path without bound. */
const MAX_ROUTE_PATH_CHARS = 2_048;
const KTOR_PACKAGES: readonly string[] = ["io.ktor.server.routing", "io.ktor.routing"];

/** `verified` when an import proves the routing DSL is Ktor's; `heuristic` when only the names say so. */
function ktorEvidence(imports: readonly ImportDecl[]): "verified" | "heuristic" {
  const proven = imports.some((decl) =>
    KTOR_PACKAGES.some((pkg) => decl.target === pkg || decl.target.startsWith(`${pkg}.`)),
  );
  return proven ? "verified" : "heuristic";
}

/**
 * The route scope of a function that is an extension of `Route` or `Routing`. The routes written in it are relative to the place the
 * function is called from, which is settled with the whole request (`common/ktor-extensions.ts`); `name` is the function.
 */
export function receiverRouteScope(state: KotlinState, receiver: string | undefined, name: string): RouteScope | undefined {
  if (receiver === undefined) return undefined;
  const simple = receiver.slice(receiver.lastIndexOf(".") + 1);
  return simple === "Route" || simple === "Routing" ? { prefix: "", blocked: false, classification: ktorEvidence(state.imports), via: name } : undefined;
}

/** The names of the Ktor DSL calls: a call of one of them is never the call of a `Route` extension function of the request. */
const DSL_NAMES: ReadonlySet<string> = new Set(["routing", "route", "method", "handle", ...KTOR_VERBS]);
/** Most calls of a file that are kept as calls that may reach a `Route` extension function. */
const MAX_ROUTE_CALLS = 512;

/** The upper-case verb of `HttpMethod.Get` (also written in full), or `undefined` when the node is not that. */
function methodVerb(node: TreeNodeLike | undefined | null): string | undefined {
  if (node === undefined || node === null || node.type !== "navigation_expression") return undefined;
  const match = /(?:^|\.)HttpMethod\.([A-Za-z]+)$/u.exec(node.text);
  const verb = match?.[1]?.toLowerCase();
  return verb !== undefined && KTOR_VERBS.has(verb) ? verb.toUpperCase() : undefined;
}

/** The value of the argument at `index` of a call, `undefined` when there is none. */
function argumentAt(args: TreeNodeLike | undefined, index: number): TreeNodeLike | undefined {
  if (args === undefined) return undefined;
  const list = kids(args, 16).filter((part) => part.type === "value_argument");
  const argument = list[index];
  return argument === undefined ? undefined : kids(argument, 4).find((part) => part.isNamed);
}

/** The name written in front of a call: the identifier, or the member after the dot. */
export function headName(head: TreeNodeLike): string | undefined {
  if (head.type === "identifier") return head.text;
  if (head.type !== "navigation_expression") return undefined;
  const last = kids(head, 8).pop();
  return last?.type === "identifier" ? last.text : undefined;
}

/** What a call looks like to the route detection. */
export interface RouteCallShape {
  readonly node: TreeNodeLike;
  readonly head: TreeNodeLike;
  readonly args: TreeNodeLike | undefined;
  /** The `lambda_literal` of the last trailing lambda, when there is one. */
  readonly lambda: TreeNodeLike | undefined;
  readonly lambdaCount: number;
}

/** The first argument of a call: its value, `undefined` when the call has none, and `null` when the argument may stand where the reader did not look (a scan that ended in a flood of comments). */
function firstArgument(args: TreeNodeLike | undefined): TreeNodeLike | undefined | null {
  if (args === undefined) return undefined;
  const list = kidsScan(args, 8);
  const argument = list.kids.find((part) => part.type === "value_argument");
  if (argument === undefined) return list.complete ? undefined : null;
  const parts = kidsScan(argument, 4);
  const value = parts.kids.find((part) => part.isNamed);
  return value === undefined ? (parts.complete ? undefined : null) : value;
}

function argumentCount(args: TreeNodeLike | undefined): number {
  return args === undefined ? 0 : kids(args, 16).filter((part) => part.type === "value_argument").length;
}

/** A route call that gets no route: the block it opens (if any) is marked so nothing below it is emitted with a wrong path. */
function skipBlock(state: KotlinState, shape: RouteCallShape, scope: RouteScope, isRoute: boolean): boolean {
  if (isRoute && shape.lambda !== undefined) {
    state.pendingLambdas.set(shape.lambda.startIndex, { kind: "route", route: { prefix: "", blocked: true, classification: scope.classification } });
  }
  return true;
}

/** Keeps a call in a routing block: it may be the call of a `Route` extension function, which then takes the prefix of the block. */
function noteCall(state: KotlinState, shape: RouteCallShape, name: string, scope: RouteScope): void {
  if (scope.blocked || DSL_NAMES.has(name)) return;
  if (state.routeCalls.length >= MAX_ROUTE_CALLS) {
    state.warn("the file has more calls in routing blocks than are followed into extension functions, so routes of an extension function may have no path");
    return;
  }
  state.routeCalls.push({ name, prefix: scope.prefix, ...(scope.via === undefined ? {} : { via: scope.via }), classification: scope.classification, line: startLine(shape.node) });
}

/** Registers a route of `verb` at `path` in the scope, and the block of the call (when it has one) with the same prefix. */
function addRoute(state: KotlinState, shape: RouteCallShape, scope: RouteScope, verb: string, path: string, opensBlock: boolean): void {
  state.routes.push({
    verb,
    path,
    framework: "ktor",
    classification: scope.classification,
    ...(scope.via === undefined ? {} : { via: scope.via }),
    line: startLine(shape.node),
    endLine: Math.max(startLine(shape.node), endLine(shape.node)),
  });
  if (opensBlock) addBlock(state, shape, scope, path);
  // The body of a handler holds no routes and no extension calls: the calls in it are the handler's own.
  else if (shape.lambda !== undefined) state.pendingLambdas.set(shape.lambda.startIndex, { kind: "route", route: { prefix: "", blocked: true, classification: scope.classification } });
}

/**
 * Handles `routing { }`, `route("/p") { }` and the verb calls inside a routing scope. Returns true
 * when the call is a route call (it then produces no call site).
 */
export function handleRouteCall(state: KotlinState, shape: RouteCallShape): boolean {
  const name = headName(shape.head);
  if (name === undefined) return false;
  const scope = state.routeScope();
  if (name === "routing" && shape.lambda !== undefined && shape.args === undefined) {
    state.pendingLambdas.set(shape.lambda.startIndex, {
      kind: "route",
      route: { prefix: "", blocked: false, classification: ktorEvidence(state.imports) },
    });
    return true;
  }
  if (scope === undefined || shape.head.type !== "identifier") return false;
  // `method(HttpMethod.Put) { }` selects the verb of the path of the block it is in.
  if (name === "method" && shape.lambda !== undefined && /HttpMethod\.\w+$/u.test(firstArgument(shape.args)?.text ?? "")) {
    if (scope.blocked) return skipBlock(state, shape, scope, true);
    const verb = methodVerb(firstArgument(shape.args));
    if (verb === undefined) {
      state.warn(`line ${startLine(shape.node)}: the method of this method block is not a standard verb, so no route was emitted`);
      return skipBlock(state, shape, scope, true);
    }
    addRoute(state, shape, scope, verb, scope.prefix === "" ? "/" : scope.prefix, true);
    return true;
  }
  const isRoute = name === "route" && shape.lambda !== undefined;
  const isVerb = KTOR_VERBS.has(name) && (shape.lambdaCount > 0 || argumentCount(shape.args) >= 2);
  if (!isRoute && !isVerb) {
    noteCall(state, shape, name, scope);
    return false;
  }
  // Inside a skipped block the routes have no known prefix; the warning of the block says so.
  if (scope.blocked) return skipBlock(state, shape, scope, isRoute);
  const argument = firstArgument(shape.args);
  // No argument is the route of the block itself; an argument that may stand past what was read is unknown, never the empty path.
  const written = argument === undefined ? "" : argument === null ? undefined : literalText(argument);
  if (written === undefined) {
    state.warn(`line ${startLine(shape.node)}: the path of this ${name} route is not a string literal or was not read completely, so no route was emitted`);
    return skipBlock(state, shape, scope, isRoute);
  }
  if (scope.prefix.length + written.length > MAX_ROUTE_PATH_CHARS) {
    state.warn(`line ${startLine(shape.node)}: the path of this ${name} route is too long, so no route was emitted`);
    return skipBlock(state, shape, scope, isRoute);
  }
  const path = joinRoutePaths(scope.prefix, written);
  if (isRoute) {
    // `route(path, HttpMethod.X) { }` is a route of that verb; a second argument of another form leaves the verb unknown.
    const second = argumentAt(shape.args, 1);
    if (second === undefined) {
      addBlock(state, shape, scope, path);
      return true;
    }
    const verb = methodVerb(second);
    if (verb === undefined) {
      state.warn(`line ${startLine(shape.node)}: the method of this route is not a standard verb, so no route was emitted`);
      return skipBlock(state, shape, scope, true);
    }
    addRoute(state, shape, scope, verb, path, true);
    return true;
  }
  addRoute(state, shape, scope, name.toUpperCase(), path, false);
  return true;
}

/** Opens the block of a `route(path) { }` call: its routes are below `path`. */
function addBlock(state: KotlinState, shape: RouteCallShape, scope: RouteScope, path: string): void {
  if (shape.lambda === undefined) return;
  state.pendingLambdas.set(shape.lambda.startIndex, { kind: "route", route: { prefix: path, blocked: false, classification: scope.classification, ...(scope.via === undefined ? {} : { via: scope.via }) } });
}
