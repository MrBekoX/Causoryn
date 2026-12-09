/**
 * The step of `finish` that reads the handler of a route against the classes that are `conditional` (`SymbolDecl.conditional`, set by `includes.ts`, `existence.ts` and the reader). A route to
 * `[Controller::class, 'index']`, or an attribute route of a controller, runs the class of that name when the route is dispatched (the router makes it by name), so when that class is
 * declared only under a condition another class of the name may handle the route: the route stays registered, but its ROUTES_TO edge is `heuristic`. The routes of the file that a loader
 * places again (`RouteExtras`) are changed too, and are marked as routes that exist for sure (`PlacedExtras.exists`): the doubt is about the handler, not about the registration.
 */
import { CONDITIONAL_HANDLER_REASON } from "../common/edge-fact.js";
import type { OutlineFile, RouteDecl, RouteExtras } from "../types.js";
import { asciiLower } from "./syntax.js";
import { phpFacts, type PlacedExtras } from "./route-facts.js";

/** The lower-cased name of the class that handles a route, without a leading backslash. */
function handlerClass(route: RouteDecl): string | undefined {
  const handler = route.handler;
  if (handler === undefined) return undefined;
  if (handler.kind === "member") return asciiLower(handler.typeName.replace(/^\\/u, ""));
  const cut = handler.qualifiedName.lastIndexOf(".");
  return cut < 0 ? undefined : asciiLower(handler.qualifiedName.slice(0, cut));
}

/** True for the route that this step caps: a sure route whose handler class is conditional. */
function capped(route: RouteDecl, conditional: ReadonlySet<string>): boolean {
  if (route.classification !== "verified" || route.doubt !== undefined) return false;
  const name = handlerClass(route);
  return name !== undefined && conditional.has(name);
}

function withDoubt(route: RouteDecl): RouteDecl {
  return { ...route, classification: "heuristic", doubt: CONDITIONAL_HANDLER_REASON };
}

/** The outlines with the routes whose handler class is conditional capped; the same array when there is none. */
export function capConditionalHandlers(outlines: OutlineFile[]): OutlineFile[] {
  const conditional = new Set<string>();
  for (const outline of outlines) {
    for (const symbol of outline.symbols) {
      if (symbol.conditional === true && (symbol.kind === "Class" || symbol.kind === "Interface")) conditional.add(asciiLower(symbol.qualifiedName));
    }
  }
  if (conditional.size === 0) return outlines;
  return outlines.map((outline) => {
    const facts = phpFacts(outline.routeLoads);
    const routes = outline.routes.some((route) => capped(route, conditional)) ? outline.routes.map((route) => (capped(route, conditional) ? withDoubt(route) : route)) : outline.routes;
    const extras = facts?.extras.some((extra) => capped(extra.route, conditional))
      ? facts.extras.map((extra): RouteExtras => (capped(extra.route, conditional) ? ({ ...extra, route: withDoubt(extra.route), exists: true } as PlacedExtras) : extra))
      : undefined;
    if (routes === outline.routes && extras === undefined) return outline;
    return { ...outline, routes, ...(facts === undefined || extras === undefined ? {} : { routeLoads: { ...facts, extras } }) };
  });
}
