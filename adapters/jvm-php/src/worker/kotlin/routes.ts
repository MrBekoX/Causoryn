/**
 * Routes. Ktor registrations (`routing { get("/p") { } }`, nested `route("/p") { }`)
 * give an `Endpoint` node but no handler link: the handler is an anonymous lambda, and a handler that
 * cannot be proven is never invented. Only literal paths are modelled.
 */
import { joinRoutePaths } from "../common/annotation-evidence.js";
import type { AccessLevel, ImportDecl, TreeNodeLike } from "../types.js";
import { literalText } from "./annotations.js";
import type { KotlinState, RouteScope } from "./state.js";
import { endLine, hasToken, kids, kidsScan, startLine, unquote } from "./shapes.js";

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
export function receiverRouteScope(state: KotlinState, receiver: string | undefined, name: string, access?: AccessLevel): RouteScope | undefined {
  if (receiver === undefined) return undefined;
  const simple = receiver.slice(receiver.lastIndexOf(".") + 1);
  return simple === "Route" || simple === "Routing"
    ? { prefix: "", blocked: false, classification: ktorEvidence(state.imports), via: name, ...(access === undefined ? {} : { viaAccess: access }) }
    : undefined;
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

/** Parses one `value_argument` into its optional named label and value expression. */
function readArgument(argument: TreeNodeLike): { readonly label?: string; readonly value: TreeNodeLike | undefined; readonly complete: boolean } {
  const parts = kidsScan(argument, 6);
  const eq = parts.kids.findIndex((part) => part.type === "=");
  if (eq >= 0) {
    const labelNode = parts.kids.slice(0, eq).find((part) => part.type === "identifier");
    const value = parts.kids.slice(eq + 1).find((part) => part.isNamed);
    return { ...(labelNode === undefined ? {} : { label: unquote(labelNode.text) }), value, complete: parts.complete };
  }
  return { value: parts.kids.find((part) => part.isNamed), complete: parts.complete };
}

/**
 * The argument matching named parameter `label` (or positional slot `index` when unnamed).
 * Returns `undefined` when absent and `null` when a comment-flood scan ended before reading it.
 */
function findArgument(args: TreeNodeLike | undefined, index: number, label: string): TreeNodeLike | undefined | null {
  if (args === undefined) return undefined;
  const scan = kidsScan(args, 16);
  const items = scan.kids.filter((part) => part.type === "value_argument");
  for (const item of items) {
    const parsed = readArgument(item);
    if (parsed.label === label) return parsed.value === undefined ? (parsed.complete ? undefined : null) : parsed.value;
  }
  const positional = items[index];
  if (positional === undefined) return scan.complete ? undefined : null;
  const parsed = readArgument(positional);
  if (parsed.label !== undefined) return undefined;
  return parsed.value === undefined ? (parsed.complete ? undefined : null) : parsed.value;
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
  /** Explicit type argument count (e.g. Ktor `get<Articles>() { }`). */
  readonly typeArguments?: number;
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
  state.routeCalls.push({
    name,
    prefix: scope.prefix,
    ...(scope.via === undefined ? {} : { via: scope.via }),
    ...(scope.viaAccess === undefined ? {} : { viaAccess: scope.viaAccess }),
    classification: scope.classification,
    line: startLine(shape.node),
  });
}

/** Registers a route of `verb` at `path` in the scope, and the block of the call (when it has one) with the same prefix. */
function addRoute(state: KotlinState, shape: RouteCallShape, scope: RouteScope, verb: string, path: string, opensBlock: boolean): void {
  state.routes.push({
    verb,
    path,
    framework: "ktor",
    classification: scope.classification,
    ...(scope.via === undefined ? {} : { via: scope.via }),
    ...(scope.viaAccess === undefined ? {} : { viaAccess: scope.viaAccess }),
    line: startLine(shape.node),
    endLine: Math.max(startLine(shape.node), endLine(shape.node)),
  });
  if (opensBlock) addBlock(state, shape, scope, path, scope.method);
  // The body of a handler holds no routes and no extension calls: the calls in it are the handler's own.
  else if (shape.lambda !== undefined) state.pendingLambdas.set(shape.lambda.startIndex, { kind: "route", route: { prefix: "", blocked: true, classification: scope.classification } });
}

/**
 * Handles Ktor type-safe resource routes written without parentheses (`get<Articles> { }`), which
 * tree-sitter-kotlin parses as `(get < Articles) > { }` (`binary_expression`). Emits an explicit
 * warning and blocks the lambda instead of silently dropping or emitting a false `GET /`.
 */
export function handleResourceRouteBinary(state: KotlinState, node: TreeNodeLike): boolean {
  const scope = state.routeScope();
  if (scope === undefined || !hasToken(node, ">", 4)) return false;
  const left = node.childForFieldName("left");
  const right = node.childForFieldName("right");
  if (left?.type !== "binary_expression" || right?.type !== "lambda_literal" || !hasToken(left, "<", 4)) return false;
  const verbNode = left.childForFieldName("left");
  const resourceNode = left.childForFieldName("right");
  if (verbNode?.type !== "identifier" || !KTOR_VERBS.has(verbNode.text)) return false;
  if (!scope.blocked) {
    state.warn(`line ${startLine(node)}: type-safe resource route ${verbNode.text}<${resourceNode?.text ?? "..."}> is not modelled, so no route was emitted`);
  }
  state.pendingLambdas.set(right.startIndex, { kind: "route", route: { prefix: "", blocked: true, classification: scope.classification } });
  return true;
}

/**
 * Handles `routing { }`, `route("/p") { }`, `method(HttpMethod.X) { }`, `handle { }` and the verb calls inside a routing scope.
 * Returns true when the call is a route call (it then produces no call site).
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
  if (name === "handle" && shape.lambda !== undefined) {
    if (scope.blocked) return skipBlock(state, shape, scope, true);
    if (scope.method !== undefined) addRoute(state, shape, scope, scope.method, scope.prefix === "" ? "/" : scope.prefix, false);
    return true;
  }
  // `method(HttpMethod.Put) { ... }` selects the HTTP verb for nested `route(...)` / `handle { }` blocks.
  const firstMethodArg = name === "method" ? findArgument(shape.args, 0, "method") : undefined;
  if (name === "method" && shape.lambda !== undefined && firstMethodArg !== null && /HttpMethod\.\w+$/u.test(firstMethodArg?.text ?? "")) {
    if (scope.blocked) return skipBlock(state, shape, scope, true);
    const verb = methodVerb(firstMethodArg);
    if (verb === undefined) {
      state.warn(`line ${startLine(shape.node)}: the method of this method block is not a standard verb, so no route was emitted`);
      return skipBlock(state, shape, scope, true);
    }
    addBlock(state, shape, scope, scope.prefix, verb);
    return true;
  }
  const isRoute = name === "route" && shape.lambda !== undefined;
  const isVerb = KTOR_VERBS.has(name) && (shape.lambdaCount > 0 || argumentCount(shape.args) >= 2);
  if (!isRoute && !isVerb) {
    noteCall(state, shape, name, scope);
    return false;
  }
  if (isVerb && shape.typeArguments !== undefined) {
    if (!scope.blocked) {
      state.warn(`line ${startLine(shape.node)}: type-safe resource route ${name}<...> is not modelled, so no route was emitted`);
    }
    return skipBlock(state, shape, scope, true);
  }
  // Inside a skipped block the routes have no known prefix; the warning of the block says so.
  if (scope.blocked) return skipBlock(state, shape, scope, isRoute);
  const argument = findArgument(shape.args, 0, "path");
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
    // `route(path, HttpMethod.X) { ... }` sets the path and verb selector for nested `handle { }` / `route(...)`.
    const second = findArgument(shape.args, 1, "method");
    if (second === undefined) {
      addBlock(state, shape, scope, path, scope.method);
      return true;
    }
    const verb = second === null ? undefined : methodVerb(second);
    if (verb === undefined) {
      state.warn(`line ${startLine(shape.node)}: the method of this route is not a standard verb, so no route was emitted`);
      return skipBlock(state, shape, scope, true);
    }
    addBlock(state, shape, scope, path, verb);
    return true;
  }
  addRoute(state, shape, scope, name.toUpperCase(), path, false);
  return true;
}

/** Opens the block of a `route(...) { }` or `method(...) { }` selector call. */
function addBlock(state: KotlinState, shape: RouteCallShape, scope: RouteScope, path: string, method?: string): void {
  if (shape.lambda === undefined) return;
  state.pendingLambdas.set(shape.lambda.startIndex, {
    kind: "route",
    route: {
      prefix: path,
      ...(method === undefined ? {} : { method }),
      blocked: false,
      classification: scope.classification,
      ...(scope.via === undefined ? {} : { via: scope.via }),
      ...(scope.viaAccess === undefined ? {} : { viaAccess: scope.viaAccess }),
    },
  });
}
