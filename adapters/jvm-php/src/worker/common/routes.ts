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
import { jaxrsHandlerRoutes } from "./jaxrs-handlers.js";
import { ktorExtensionRoutes } from "./ktor-extensions.js";
import { springRoutes } from "./spring-handlers.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

/** Why the routes of an unreadable file are not emitted. */
const UNREADABLE_ROUTES_REASON = "a part of the file could not be read completely, so the path or the verb of a route may have been misread";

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
    const entry = index.entryOf(handler.file ?? file.path, handler.qualifiedName) ?? index.lookup(handler.qualifiedName)[0];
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
  // The Spring routes need the whole request (a mapping may be inherited from another file), so they are derived here and given to the file that holds their mapping annotation.
  const spring = springRoutes(index, hierarchy, () => builder.isStopped);
  const jaxrs = jaxrsHandlerRoutes(index, hierarchy, () => builder.isStopped);
  spring.routes.push(...jaxrs.routes);
  spring.warnings.push(...jaxrs.warnings);
  for (const [file, count] of jaxrs.skipped) spring.skipped.set(file, (spring.skipped.get(file) ?? 0) + count);
  const derived = new Map<OutlineFile, RouteDecl[]>();
  for (const { file, route } of spring.routes) derived.set(file, [...(derived.get(file) ?? []), route]);
  // The Ktor routes of a `Route` extension function take the prefix of the routing block that calls it.
  const extensions = ktorExtensionRoutes(index.files);
  for (const { file, route } of extensions.routes) derived.set(file, [...(derived.get(file) ?? []), route]);
  for (const { file, text } of extensions.warnings) builder.addWarning(`${file.path}: ${text}`);
  for (const { file, text } of spring.warnings) builder.addWarning(`${file.path}: ${text}`);
  for (const [file, count] of spring.skipped) builder.addWarning(`${file.path}: ${String(count)} route(s) were not emitted: ${UNREADABLE_ROUTES_REASON}`);
  for (const file of index.files) {
    if (builder.isStopped) return;
    // A file with an unread part may have misread the path, the verb or the prefix of any of its routes: unknown is not a value, so such a route is not emitted (the treatment of a
    // route whose argument is not a literal, `spring-routes.ts`). The reader that knows which input it did not read has already skipped that route, or capped it with a doubt of its
    // own (`RouteDecl.doubt`: a route whose verbs were not read is `heuristic`, and stays so); this is the backstop for every other route of the file.
    const written = file.routes.filter((route) => route.via === undefined);
    const own = file.unreadable === true ? written.filter((route) => route.doubt !== undefined) : written;
    const routes = [...own, ...(derived.get(file) ?? [])];
    if (own.length < written.length) builder.addWarning(`${file.path}: ${String(written.length - own.length)} route(s) were not emitted: ${UNREADABLE_ROUTES_REASON}`);
    for (const written of routes) {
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
