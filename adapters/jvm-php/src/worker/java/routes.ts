/**
 * Routes of the methods of a file: Spring MVC and WebFlux annotations (through the shared
 * `spring-routes` helper) and JAX-RS annotations. The annotation sits on the handler, so the route
 * points to the method that carries it. Only literal paths are read; a path that is a constant or an
 * expression produces a warning and no route.
 */
import type { ImportDecl, RouteDecl } from "../types.js";
import type { MemberRecord, TypeScope } from "./state.js";
import {
  annotationEvidence,
  type AnnotationEvidence,
  joinRoutePaths,
  literalPaths,
  pathArgument,
  springMemberRoutes,
  springTypeContext,
  hasUnreadAnnotations,
  headsOf,
  type FrameworkPackages,
  type RouteAnnotation,
  type SpringTypeContext,
} from "./spring-routes.js";

const JAXRS: FrameworkPackages = {
  prefixes: ["javax.ws.rs.", "jakarta.ws.rs."],
  packages: ["javax.ws.rs", "jakarta.ws.rs"],
};
const JAXRS_VERBS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);

function simpleName(written: string): string {
  return written.slice(written.lastIndexOf(".") + 1);
}

function jaxrsEvidence(imports: readonly ImportDecl[], written: string): AnnotationEvidence {
  return annotationEvidence(imports, written, JAXRS);
}

interface JaxrsClass {
  readonly prefixes: readonly string[];
  readonly verified: boolean;
  readonly blocked: boolean;
  /** True when `blocked` is because the annotations of the class were not read completely. */
  readonly unread?: boolean;
  /** The first segments of the qualified annotation names that proved the class-level `@Path` (see `RouteDecl.qualifiedHeads`). */
  readonly heads: readonly string[];
}

function jaxrsClass(imports: readonly ImportDecl[], annotations: readonly RouteAnnotation[]): JaxrsClass | undefined {
  const unread = hasUnreadAnnotations(annotations);
  for (const annotation of annotations) {
    if (simpleName(annotation.name) !== "Path") continue;
    const evidence = jaxrsEvidence(imports, annotation.name);
    if (evidence === "foreign") continue;
    const { paths, dynamic } = literalPaths(pathArgument(annotation));
    return { prefixes: paths.length === 0 ? [""] : paths, verified: evidence === "verified", blocked: dynamic || unread, ...(unread ? { unread } : {}), heads: headsOf([], annotation.name, evidence) };
  }
  return undefined;
}

function jaxrsRoutes(
  imports: readonly ImportDecl[],
  resource: JaxrsClass,
  member: MemberRecord,
): { readonly routes: RouteDecl[]; readonly warnings: string[] } {
  const routes: RouteDecl[] = [];
  const warnings: string[] = [];
  const handler = member.symbol.qualifiedName;
  // A path or a verb that was not read may change the ones that were: the member has no route.
  if (hasUnreadAnnotations(member.annotations)) {
    warnings.push(`the annotations of ${handler} were not read completely, so its routes were not emitted`);
    return { routes, warnings };
  }
  const verbs: { readonly verb: string; readonly annotation: RouteAnnotation; readonly verified: boolean; readonly evidence: AnnotationEvidence }[] = [];
  let methodPath: RouteAnnotation | undefined;
  for (const annotation of member.annotations) {
    const simple = simpleName(annotation.name);
    if (simple === "Path") {
      if (jaxrsEvidence(imports, annotation.name) !== "foreign") methodPath = annotation;
    } else if (JAXRS_VERBS.has(simple)) {
      const evidence = jaxrsEvidence(imports, annotation.name);
      if (evidence !== "foreign") verbs.push({ verb: simple, annotation, verified: evidence === "verified", evidence });
    }
  }
  if (verbs.length === 0) return { routes, warnings };
  if (resource.blocked) {
    warnings.push(
      resource.unread === true
        ? `the annotations of the class that holds ${handler} were not read completely, so its routes were not emitted`
        : `the class-level path of ${handler} is not a string literal, so its routes were not emitted`,
    );
    return { routes, warnings };
  }
  const own = methodPath === undefined ? { paths: [""], dynamic: false } : literalPaths(pathArgument(methodPath));
  if (own.dynamic) warnings.push(`a route path of ${handler} is not a string literal, so that route was not emitted`);
  const memberPaths = own.paths.length === 0 && !own.dynamic ? [""] : own.paths;
  const pathVerified = methodPath === undefined || jaxrsEvidence(imports, methodPath.name) === "verified";
  for (const { verb, annotation, verified, evidence } of verbs) {
    const verifiedRoute = resource.verified && verified && pathVerified;
    const heads = verifiedRoute ? headsOf(methodPath === undefined ? resource.heads : headsOf(resource.heads, methodPath.name, jaxrsEvidence(imports, methodPath.name)), annotation.name, evidence) : [];
    for (const prefix of resource.prefixes) {
      for (const memberPath of memberPaths) {
        routes.push({
          verb,
          path: joinRoutePaths(prefix, memberPath),
          handler: { kind: "symbol", qualifiedName: handler },
          framework: "jaxrs",
          classification: verifiedRoute ? "verified" : "heuristic",
          ...(heads.length === 0 ? {} : { qualifiedHeads: heads }),
          line: annotation.line,
          endLine: annotation.endLine,
        });
      }
    }
  }
  return { routes, warnings };
}

/** The routes and the warnings of the methods of a file. */
export function buildRoutes(
  members: readonly MemberRecord[],
  imports: readonly ImportDecl[],
): { readonly routes: RouteDecl[]; readonly warnings: string[] } {
  const routes: RouteDecl[] = [];
  const warnings: string[] = [];
  const spring = new Map<TypeScope, SpringTypeContext | undefined>();
  const resources = new Map<TypeScope, JaxrsClass | undefined>();
  for (const member of members) {
    if (!member.isMethod || member.annotations.length === 0) continue;
    if (!spring.has(member.owner)) spring.set(member.owner, springTypeContext(imports, member.owner.annotations));
    if (!resources.has(member.owner)) resources.set(member.owner, jaxrsClass(imports, member.owner.annotations));
    const context = spring.get(member.owner);
    if (context !== undefined) {
      const found = springMemberRoutes(context, member.annotations, member.symbol.qualifiedName, member.symbol.span);
      routes.push(...found.routes);
      warnings.push(...found.warnings);
    }
    const resource = resources.get(member.owner);
    if (resource !== undefined) {
      const found = jaxrsRoutes(imports, resource, member);
      routes.push(...found.routes);
      warnings.push(...found.warnings);
    }
  }
  return { routes, warnings };
}
