/**
 * Routes: one `Endpoint` node per route registration and a ROUTES_TO edge to the handler when the
 * handler is a declaration of the request. Inline handlers and handlers that cannot be found keep
 * the endpoint and say so in a warning; no handler is ever invented.
 */
import type { NodeRef, ResponseBuilder } from "../facts.js";
import { boundedName, boundedQualifiedName } from "../names.js";
import type { OutlineFile, RouteDecl } from "../types.js";
import { CONDITIONAL_HANDLER_REASON, DOUBT_REASONS, edgeFact } from "./edge-fact.js";
import { inheritedPhpRoutes } from "./php-inherited.js";
import { PhpLevels } from "./php-levels.js";
import { doubtOf, type Hierarchy } from "./hierarchy.js";
import { QUALIFIED_HEAD_REASON, routeWithHeads } from "./qualified-heads.js";
import { ScopeCaps } from "./call-caps.js";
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
): { readonly entry: SymbolEntry; readonly from?: SymbolEntry; readonly doubt?: string } | { readonly problem: string } {
  const handler = route.handler;
  if (handler === undefined) return { problem: "the handler is inline (a closure or lambda), so there is no ROUTES_TO edge" };
  if (handler.kind === "symbol") {
    const all = index.lookup(handler.qualifiedName);
    const entry = index.entryOf(handler.file ?? file.path, handler.qualifiedName) ?? all[0];
    if (entry === undefined) return { problem: `the handler ${boundedName(handler.qualifiedName)} was not found in the request` };
    const doubt = handler.file === undefined && new Set(all.map((candidate) => candidate.file.path)).size > 1 ? "more than one declaration of this handler exists in the request" : undefined;
    return doubt === undefined ? { entry } : { entry, doubt };
  }
  // The type name is written in the routes file: bind it in the scope of that file.
  const scope: SymbolEntry = {
    file,
    symbol: { kind: "Function", qualifiedName: "", name: "", span: { startLine: route.line, endLine: route.endLine } },
  };
  const type = index.resolveTypeName(scope, handler.typeName);
  const label = `${boundedName(handler.typeName)}.${boundedName(handler.member)}`;
  if (type.kind === "external") return { problem: `the handler ${label} was not found in the request` };
  const lookup = hierarchy.lookupMembers(type.entry, handler.member, -1, true);
  const found = lookup.found.first[0];
  if (found === undefined) return { problem: `the handler ${label} was not found in the request` };
  let doubt: string | undefined;
  if (found.symbol.access === "private" || found.symbol.access === "protected") {
    doubt = "the controller handler method is not public and may not be callable by the router";
  } else if (type.others.length > 0) {
    doubt = "more than one class of this controller name is declared in the request";
  } else if (type.open === true || (type.byWildcard === true && index.settings.incomplete === true)) {
    doubt = "the controller class binding is not proven in this request";
  } else {
    const memberDoubt = doubtOf(lookup) ?? (lookup.found.count > 1 ? "several" : undefined);
    if (memberDoubt !== undefined) doubt = DOUBT_REASONS[memberDoubt];
  }
  return doubt === undefined ? { entry: found, from: type.entry } : { entry: found, from: type.entry, doubt };
}

/**
 * The handler of a route that a class has by a method it inherits: a method of the class that has no declaration of its own (the framework reports the route under the class, `Class::method`).
 * The node stands in the file of the class, with the span of the class when the method is in another file, and is contained by the class; it is emitted once for all the routes of the method.
 */
function inheritedHandler(index: SymbolIndex, builder: ResponseBuilder, emitted: Set<string>, given: { readonly owner: SymbolEntry; readonly method: SymbolEntry }): NodeRef {
  const { owner, method } = given;
  const ref: NodeRef = { kind: "Method", qualifiedName: `${owner.symbol.qualifiedName}.${method.symbol.name}`, relativePath: owner.file.path };
  const key = `${ref.relativePath}\u0000${ref.qualifiedName}`;
  if (emitted.has(key)) return ref;
  emitted.add(key);
  const span = method.file === owner.file ? method.symbol.span : owner.symbol.span;
  builder.addNode({ ...ref, span, attributes: method.symbol.cyclomatic === undefined ? {} : { cyclomatic: method.symbol.cyclomatic } });
  builder.addEdge(edgeFact("CONTAINS", index.refOf(owner), ref, "verified", { file: owner.file, ...span }, "declaration inside its container"));
  return ref;
}

/** The class or trait that declares a method (the method itself when the index has no entry for its parent). */
function declaringClass(index: SymbolIndex, method: SymbolEntry): SymbolEntry {
  return (method.symbol.parent === undefined ? undefined : index.entryOf(method.file.path, method.symbol.parent)) ?? method;
}

/** Emits Endpoint nodes and ROUTES_TO edges for every route of the request. */
export function emitRoutes(index: SymbolIndex, hierarchy: Hierarchy, builder: ResponseBuilder, levels?: PhpLevels): void {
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
  // PHP: the routes that a concrete class has from the methods it inherits (a parent class, a trait) and from attributes that extend `Route`.
  const inherited = new Map<RouteDecl, { readonly owner: SymbolEntry; readonly method: SymbolEntry }>();
  const phpRoutes = index.settings.language === "php" ? inheritedPhpRoutes(index, hierarchy, levels ?? new PhpLevels(index, hierarchy), () => builder.isStopped) : undefined;
  for (const { file, route, inherited: from } of phpRoutes?.routes ?? []) {
    derived.set(file, [...(derived.get(file) ?? []), route]);
    if (from !== undefined) inherited.set(route, from);
  }
  for (const { file, text } of phpRoutes?.warnings ?? []) builder.addWarning(`${file.path}: ${text}`);
  const emittedHandlers = new Set<string>();
  let caps: ScopeCaps | undefined;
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
      const from = inherited.get(written);
      const found = from === undefined ? findHandler(index, hierarchy, file, route) : { ref: inheritedHandler(index, builder, emittedHandlers, from) };
      if ("problem" in found) {
        builder.addWarning(`${file.path}: route ${name}: ${found.problem}`);
        continue;
      }
      // PHP: the method that handles the route is the one of the class that was declared first under its name. A route is capped when a class or a trait on the way from the class of the
      // route to the one that declares the method is conditional (`ScopeCaps.handlerPathIsConditional`); a route whose own class is conditional is capped before (`capConditionalHandlers`).
      const handlerOf = from ?? ("entry" in found && found.from !== undefined ? { owner: found.from, method: found.entry } : undefined);
      const handlerDoubt = "doubt" in found ? found.doubt : undefined;
      const capped = route.classification === "verified" && handlerOf !== undefined && index.settings.language === "php" && (caps ??= new ScopeCaps(index, hierarchy)).handlerPathIsConditional(handlerOf.owner, declaringClass(index, handlerOf.method));
      const resolution = capped || handlerDoubt !== undefined ? "heuristic" : route.classification;
      builder.addEdge(
        edgeFact(
          "ROUTES_TO",
          { kind: "Endpoint", qualifiedName: name, relativePath: file.path },
          "ref" in found ? found.ref : index.refOf(found.entry),
          resolution,
          { file, startLine: route.line, endLine: route.endLine },
          `${route.framework} route registration`,
          {
            evidenceKind: "route-attribute",
            ...(resolution === "heuristic"
              ? { ambiguity: { candidates: ["ref" in found ? found.ref.qualifiedName : found.entry.symbol.qualifiedName], reason: (capped ? CONDITIONAL_HANDLER_REASON : undefined) ?? handlerDoubt ?? route.doubt ?? (written.classification === "verified" ? QUALIFIED_HEAD_REASON : "the framework is recognized only by a simple name, not by an import") } }
              : {}),
          },
        ),
      );
    }
  }
}
