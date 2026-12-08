/**
 * Routes. Spring annotations on Kotlin controllers go through the shared Spring implementation, so
 * Java and Kotlin agree. Ktor registrations (`routing { get("/p") { } }`, nested `route("/p") { }`)
 * give an `Endpoint` node but no handler link: the handler is an anonymous lambda, and a handler that
 * cannot be proven is never invented. Only literal paths are modelled.
 */
import { joinRoutePaths, springMemberRoutes, springTypeContext, type SpringTypeContext } from "../java/spring-routes.js";
import type { ImportDecl, TreeNodeLike } from "../types.js";
import { routeAnnotations, literalText, type AnnotationInfo } from "./annotations.js";
import type { KotlinState, RouteScope, TypeScope } from "./state.js";
import { endLine, kids, kidsScan, startLine } from "./shapes.js";

const KTOR_VERBS: ReadonlySet<string> = new Set(["get", "post", "put", "delete", "patch", "head", "options"]);
/** Longest composed route path; nested `route` blocks cannot grow a path without bound. */
const MAX_ROUTE_PATH_CHARS = 2_048;
const KTOR_PACKAGES: readonly string[] = ["io.ktor.server.routing", "io.ktor.routing"];

/** The Spring context of a class from its annotations, or `undefined` when it is no controller. */
export function springContext(imports: readonly ImportDecl[], annotations: readonly AnnotationInfo[]): SpringTypeContext | undefined {
  return annotations.length === 0 ? undefined : springTypeContext(imports, routeAnnotations(annotations));
}

/** Records the Spring routes of one member of a controller. */
export function recordSpringRoutes(
  state: KotlinState,
  type: TypeScope,
  annotations: readonly AnnotationInfo[],
  handler: string,
  span: { readonly startLine: number; readonly endLine: number },
): void {
  if (type.spring === undefined || annotations.length === 0) return;
  const found = springMemberRoutes(type.spring, routeAnnotations(annotations), handler, span);
  state.routes.push(...found.routes);
  for (const warning of found.warnings) state.warn(warning);
}

/** `verified` when an import proves the routing DSL is Ktor's; `heuristic` when only the names say so. */
function ktorEvidence(imports: readonly ImportDecl[]): "verified" | "heuristic" {
  const proven = imports.some((decl) =>
    KTOR_PACKAGES.some((pkg) => decl.target === pkg || decl.target.startsWith(`${pkg}.`)),
  );
  return proven ? "verified" : "heuristic";
}

/** The route scope of a function that is an extension of `Route` or `Routing`. */
export function receiverRouteScope(state: KotlinState, receiver: string | undefined): RouteScope | undefined {
  if (receiver === undefined) return undefined;
  const simple = receiver.slice(receiver.lastIndexOf(".") + 1);
  return simple === "Route" || simple === "Routing" ? { prefix: "", blocked: false, classification: ktorEvidence(state.imports) } : undefined;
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
  const isRoute = name === "route" && shape.lambda !== undefined;
  const isVerb = KTOR_VERBS.has(name) && (shape.lambdaCount > 0 || argumentCount(shape.args) >= 2);
  if (!isRoute && !isVerb) return false;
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
    if (shape.lambda !== undefined) {
      state.pendingLambdas.set(shape.lambda.startIndex, { kind: "route", route: { prefix: path, blocked: false, classification: scope.classification } });
    }
    return true;
  }
  state.routes.push({
    verb: name.toUpperCase(),
    path,
    framework: "ktor",
    classification: scope.classification,
    line: startLine(shape.node),
    endLine: Math.max(startLine(shape.node), endLine(shape.node)),
  });
  return true;
}
