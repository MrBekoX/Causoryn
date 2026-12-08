/**
 * Routes: one `Endpoint` node per route registration and a ROUTES_TO edge to the handler when the
 * handler is a declaration of the request. Inline handlers and handlers that cannot be found keep
 * the endpoint and say so in a warning; no handler is ever invented.
 */
import type { ResponseBuilder } from "../facts.js";
import { boundedName, boundedQualifiedName } from "../names.js";
import type { OutlineFile, RouteDecl } from "../types.js";
import { edgeFact } from "./edge-fact.js";
import type { Hierarchy } from "./hierarchy.js";
import { QUALIFIED_HEAD_REASON, routeWithHeads } from "./qualified-heads.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

function endpointName(route: RouteDecl): { readonly name: string; readonly path: string } {
  const path = boundedQualifiedName(route.path.startsWith("/") ? route.path : `/${route.path}`);
  return { name: `${route.verb} ${path}`, path };
}

/** The declaration a route handler stands for, or why there is none. */
function findHandler(
  index: SymbolIndex,
  hierarchy: Hierarchy,
  file: OutlineFile,
  route: RouteDecl,
): { readonly entry: SymbolEntry } | { readonly problem: string } {
  const handler = route.handler;
  if (handler === undefined) return { problem: "the handler is inline (a closure or lambda), so there is no ROUTES_TO edge" };
  if (handler.kind === "symbol") {
    const entry = index.entryOf(file.path, handler.qualifiedName) ?? index.lookup(handler.qualifiedName)[0];
    return entry === undefined
      ? { problem: `the handler ${boundedName(handler.qualifiedName)} was not found in the request` }
      : { entry };
  }
  // The type name is written in the routes file: bind it in the scope of that file.
  const scope: SymbolEntry = {
    file,
    symbol: { kind: "Function", qualifiedName: "", name: "", span: { startLine: route.line, endLine: route.endLine } },
  };
  const type = index.resolveTypeName(scope, handler.typeName);
  const label = `${boundedName(handler.typeName)}.${boundedName(handler.member)}`;
  if (type.kind === "external") return { problem: `the handler ${label} was not found in the request` };
  const found = hierarchy.findMembers(type.entry, handler.member, -1, true).first[0];
  return found === undefined ? { problem: `the handler ${label} was not found in the request` } : { entry: found };
}

/** Emits Endpoint nodes and ROUTES_TO edges for every route of the request. */
export function emitRoutes(index: SymbolIndex, hierarchy: Hierarchy, builder: ResponseBuilder): void {
  for (const file of index.files) {
    if (builder.isStopped) return;
    for (const written of file.routes) {
      const route = routeWithHeads(index, file, written);
      const { name, path } = endpointName(route);
      builder.addNode({
        kind: "Endpoint",
        qualifiedName: name,
        relativePath: file.path,
        span: { startLine: route.line, endLine: Math.max(route.line, route.endLine) },
        attributes: { method: route.verb, path },
      });
      const found = findHandler(index, hierarchy, file, route);
      if ("problem" in found) {
        builder.addWarning(`${file.path}: route ${name}: ${found.problem}`);
        continue;
      }
      builder.addEdge(
        edgeFact(
          "ROUTES_TO",
          { kind: "Endpoint", qualifiedName: name, relativePath: file.path },
          index.refOf(found.entry),
          route.classification,
          { file, startLine: route.line, endLine: route.endLine },
          `${route.framework} route registration`,
          {
            evidenceKind: "route-attribute",
            ...(route.classification === "heuristic"
              ? { ambiguity: { candidates: [found.entry.symbol.qualifiedName], reason: route.doubt ?? (written.classification === "verified" ? QUALIFIED_HEAD_REASON : "the framework is recognized only by a simple name, not by an import") } }
              : {}),
          },
        ),
      );
    }
  }
}
