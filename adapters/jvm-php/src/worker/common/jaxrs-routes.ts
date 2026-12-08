/**
 * JAX-RS routes of one method: the class-level `@Path` (`jaxrsClass`) and the verb and path annotations of the method (`jaxrsRoutes`), each read with the imports of the file that
 * writes it. Only literal paths are read; a path that is a constant or an expression produces a warning and no route.
 */
import {
  annotationEvidence,
  type AnnotationEvidence,
  joinRoutePaths,
  literalPaths,
  pathArgument,
  hasUnreadAnnotations,
  headsOf,
  UNREAD_ANNOTATION,
  type FrameworkPackages,
  type RouteAnnotation,
} from "./annotation-evidence.js";
import type { ImportDecl, RouteDecl, RouteHandler } from "../types.js";

const JAXRS: FrameworkPackages = {
  prefixes: ["javax.ws.rs.", "jakarta.ws.rs."],
  packages: ["javax.ws.rs", "jakarta.ws.rs"],
};
const JAXRS_VERBS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);
/** The annotations of a method that make Jersey stop the search for annotations at it, besides the verbs (`AnnotatedMethod`: `@Path`, `@Produces`, `@Consumes`). */
const METHOD_ANNOTATIONS: ReadonlySet<string> = new Set(["Path", "Produces", "Consumes"]);
/** The annotations of a parameter that make Jersey stop the search at the method (`AnnotatedMethod.PARAMETER_ANNOTATIONS`). */
const PARAMETER_ANNOTATIONS: ReadonlySet<string> = new Set(["Context", "Encoded", "DefaultValue", "MatrixParam", "QueryParam", "CookieParam", "HeaderParam", "PathParam", "FormParam"]);
/** The packages of the parameter annotations: `@Context` lives in `core`, the others in the package of the API. */
const JAXRS_PARAMETERS: FrameworkPackages = {
  prefixes: ["javax.ws.rs.", "jakarta.ws.rs."],
  packages: ["javax.ws.rs", "jakarta.ws.rs", "javax.ws.rs.core", "jakarta.ws.rs.core"],
};

function simpleName(written: string): string {
  return written.slice(written.lastIndexOf(".") + 1);
}

function jaxrsEvidence(imports: readonly ImportDecl[], written: string): AnnotationEvidence {
  return annotationEvidence(imports, written, JAXRS);
}

export interface JaxrsClass {
  readonly prefixes: readonly string[];
  readonly verified: boolean;
  readonly blocked: boolean;
  /** True when `blocked` is because the annotations of the class were not read completely. */
  readonly unread?: boolean;
  /** The first segments of the qualified annotation names that proved the class-level `@Path` (see `RouteDecl.qualifiedHeads`). */
  readonly heads: readonly string[];
}

export function jaxrsClass(imports: readonly ImportDecl[], annotations: readonly RouteAnnotation[]): JaxrsClass | undefined {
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

/**
 * Whether the annotations of a method stop Jersey's search for the annotations of a method (`AnnotatedMethod.findAnnotatedMethod`, JAX-RS "Annotation Inheritance": a method that has any JAX-RS
 * annotation hides all the annotations of the methods it overrides): `yes` when one of its annotations, or of its parameters, is proven to be one of the API's (a verb, `@Path`, `@Produces`,
 * `@Consumes`, `@Context`, `@Encoded`, `@DefaultValue`, `@MatrixParam`, `@QueryParam`, `@CookieParam`, `@HeaderParam`, `@PathParam`, `@FormParam`), `maybe` when one has such a name that no import
 * proves or when part of the annotations was not read, and `no` otherwise.
 */
export function jaxrsStops(
  imports: readonly ImportDecl[],
  annotations: readonly RouteAnnotation[] | undefined,
  parameterAnnotations: readonly string[] | undefined,
): "yes" | "maybe" | "no" {
  let result: "yes" | "maybe" | "no" = "no";
  const note = (evidence: AnnotationEvidence): void => {
    if (evidence === "verified") result = "yes";
    else if (evidence === "heuristic" && result === "no") result = "maybe";
  };
  for (const annotation of annotations ?? []) {
    if (annotation.name === UNREAD_ANNOTATION) {
      if (result === "no") result = "maybe";
      continue;
    }
    const simple = simpleName(annotation.name);
    if (JAXRS_VERBS.has(simple) || METHOD_ANNOTATIONS.has(simple)) note(jaxrsEvidence(imports, annotation.name));
  }
  for (const written of parameterAnnotations ?? []) {
    if (written === UNREAD_ANNOTATION) {
      if (result === "no") result = "maybe";
      continue;
    }
    if (PARAMETER_ANNOTATIONS.has(simpleName(written))) note(annotationEvidence(imports, written, JAXRS_PARAMETERS));
  }
  return result;
}

export function jaxrsRoutes(
  imports: readonly ImportDecl[],
  resource: JaxrsClass,
  annotations: readonly RouteAnnotation[],
  handler: string,
  reference: RouteHandler,
): { readonly routes: RouteDecl[]; readonly warnings: string[] } {
  const routes: RouteDecl[] = [];
  const warnings: string[] = [];
  // A path or a verb that was not read may change the ones that were: the member has no route.
  if (hasUnreadAnnotations(annotations)) {
    warnings.push(`the annotations of ${handler} were not read completely, so its routes were not emitted`);
    return { routes, warnings };
  }
  const verbs: { readonly verb: string; readonly annotation: RouteAnnotation; readonly verified: boolean; readonly evidence: AnnotationEvidence }[] = [];
  let methodPath: RouteAnnotation | undefined;
  for (const annotation of annotations) {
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
          handler: reference,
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

