/**
 * Spring MVC and WebFlux route annotations, mapped to routes. The module is language neutral: it
 * works over annotation data (names and literal argument values) and the imports of a file, never
 * over syntax-tree nodes, so the Java and the Kotlin analyzers share one implementation. A language
 * support turns its annotations into `RouteAnnotation` values and calls `springTypeContext` once per
 * type and `springMemberRoutes` once per member.
 *
 * Only literal paths are modelled. A path that is a constant or an expression produces no route and
 * a warning. The framework is `verified` only when the annotations are imported from
 * `org.springframework`; with simple names alone the routes are `heuristic`.
 */
import type { ImportDecl, RouteDecl, SourceSpan } from "../types.js";

/** One value inside an annotation argument. */
export type AnnotationItem =
  /** A string literal without escapes or interpolation. */
  | { readonly kind: "string"; readonly value: string }
  /** A name or qualified name (`GET`, `RequestMethod.GET`). */
  | { readonly kind: "name"; readonly value: string }
  /** Anything else: a constant, a concatenation, a call. */
  | { readonly kind: "dynamic" };

/** An annotation with the arguments a route needs. */
export interface RouteAnnotation {
  /** The name as written (`GetMapping` or `org.springframework.web.bind.annotation.GetMapping`). */
  readonly name: string;
  /** Argument values by name; the single unnamed argument is stored under `value`. An array gives several items. */
  readonly arguments: Readonly<Record<string, readonly AnnotationItem[]>>;
  readonly line: number;
  readonly endLine: number;
}

/**
 * The name of the annotation that stands for the annotations of a declaration that were not read: an annotation list past the cap, or a modifier list that was cut by a flood of
 * comments. It is the last entry of the list that was read. An annotation that was not read may be a mapping, so it is unknown, never absent: the class-level prefix and the verbs of
 * a class with such a list are unknown, and a member with such a list has no route (a warning says so).
 */
export const UNREAD_ANNOTATION = "\u0000unread";

/** True when the annotations of a declaration include the marker of an unread part. */
export function hasUnreadAnnotations(annotations: readonly { readonly name: string }[]): boolean {
  return annotations.some((annotation) => annotation.name === UNREAD_ANNOTATION);
}

/** What is known about the controller type that holds the routes. */
export interface SpringTypeContext {
  readonly imports: readonly ImportDecl[];
  /** Class-level path prefixes; `[""]` when the type has no class-level mapping. */
  readonly prefixes: readonly string[];
  /** True when the class-level annotations are imported from Spring. */
  readonly verified: boolean;
  /** Set when a class-level path is not a literal, or the annotations of the class were not read completely: no member route can be computed. */
  readonly blocked: boolean;
  /** True when `blocked` is because the annotation list of the class was not read completely (the class-level mapping may be unread). */
  readonly unread?: boolean;
  /** The first segments of the qualified annotation names that proved the class-level annotations (see `RouteDecl.qualifiedHeads`). */
  readonly heads: readonly string[];
}

/** Routes of one member and the warnings the member produced. */
export interface SpringMemberRoutes {
  readonly routes: RouteDecl[];
  readonly warnings: string[];
}

const WEB: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.web.bind.annotation"] };
const STEREOTYPE: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.stereotype"] };
/** Most routes one member may produce (path prefixes times paths times verbs). */
const MAX_ROUTES_PER_MEMBER = 64;

const VERB_BY_ANNOTATION: Readonly<Record<string, string>> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  DeleteMapping: "DELETE",
  PatchMapping: "PATCH",
};
const HTTP_VERBS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE"]);

/** The simple name of a written name. */
function simpleName(written: string): string {
  return written.slice(written.lastIndexOf(".") + 1);
}

/** How well the imports of a file prove that an annotation name is the annotation of a framework. */
export type AnnotationEvidence =
  /** An import, a wildcard import of its package, or a qualified name proves it. */
  | "verified"
  /** Nothing proves or disproves it; only the simple name is known. */
  | "heuristic"
  /** The name is imported from, or qualified with, another package: it is not the framework's annotation. */
  | "foreign";

/** Where the annotations of a framework live: package names, and the prefixes an import of the framework starts with. */
export interface FrameworkPackages {
  readonly prefixes: readonly string[];
  readonly packages: readonly string[];
}

/** The imports of a file by the name they introduce, built once per list of imports. */
export interface ImportIndex {
  /** Single-type imports by local name; the first import of a name wins. */
  readonly explicit: ReadonlyMap<string, string>;
  /** Packages that are imported with a wildcard. */
  readonly wildcards: ReadonlySet<string>;
}

const INDEXES = new WeakMap<readonly ImportDecl[], ImportIndex>();

/** The index of `imports`; a file with thousands of imports and annotated members stays linear. */
export function importIndex(imports: readonly ImportDecl[]): ImportIndex {
  const known = INDEXES.get(imports);
  if (known !== undefined) return known;
  const explicit = new Map<string, string>();
  const wildcards = new Set<string>();
  for (const decl of imports) {
    if (decl.form === "type") {
      const local = decl.alias ?? simpleName(decl.target);
      if (!explicit.has(local)) explicit.set(local, decl.target);
    } else if (decl.form === "wildcard") {
      wildcards.add(decl.target);
    }
  }
  const index: ImportIndex = { explicit, wildcards };
  INDEXES.set(imports, index);
  return index;
}

/**
 * Evidence that the annotation written as `written` belongs to the framework. An explicit import of
 * the name decides; otherwise a wildcard import of one of the framework's packages proves it.
 */
export function annotationEvidence(
  imports: readonly ImportDecl[],
  written: string,
  framework: FrameworkPackages,
): AnnotationEvidence {
  if (written.includes(".")) {
    const owner = written.slice(0, written.lastIndexOf("."));
    return framework.packages.includes(owner) ? "verified" : "foreign";
  }
  const index = importIndex(imports);
  const target = index.explicit.get(written);
  if (target !== undefined) return framework.prefixes.some((prefix) => target.startsWith(prefix)) ? "verified" : "foreign";
  return framework.packages.some((name) => index.wildcards.has(name)) ? "verified" : "heuristic";
}

/** The first segment of a qualified name (`org` of `org.springframework.stereotype.Controller`), or `undefined` for a simple name. */
export function qualifiedHead(written: string): string | undefined {
  const cut = written.indexOf(".");
  return cut < 0 ? undefined : written.slice(0, cut);
}

/** `heads` and the head of `written` when `written` is a qualified name that `evidence` proves: the names that a type in scope would turn into a member path. */
export function headsOf(heads: readonly string[], written: string, evidence: AnnotationEvidence): readonly string[] {
  const head = evidence === "verified" ? qualifiedHead(written) : undefined;
  return head === undefined || heads.includes(head) ? heads : [...heads, head];
}

/** Joins path pieces with single slashes, a leading slash and no trailing slash (except for the root). */
export function joinRoutePaths(...pieces: readonly string[]): string {
  const joined = `/${pieces.join("/")}`.replace(/\/{2,}/gu, "/");
  return joined.length > 1 && joined.endsWith("/") ? joined.slice(0, -1) : joined;
}

/** The string items of an argument, and whether anything in it is not a literal. */
export function literalPaths(items: readonly AnnotationItem[] | undefined): { readonly paths: string[]; readonly dynamic: boolean } {
  const paths: string[] = [];
  let dynamic = false;
  for (const item of items ?? []) {
    if (item.kind === "string") paths.push(item.value);
    else dynamic = true;
  }
  return { paths, dynamic };
}

/** The argument holding the paths of a mapping annotation (`value` and `path` are aliases). */
export function pathArgument(annotation: RouteAnnotation): readonly AnnotationItem[] | undefined {
  return annotation.arguments["value"] ?? annotation.arguments["path"];
}

/**
 * Looks at the annotations of a type. A type is a Spring controller when it carries `@RestController`,
 * `@Controller` or a class-level `@RequestMapping` (an annotation imported from another framework does
 * not count). The class-level `@RequestMapping` gives the path prefixes.
 */
export function springTypeContext(
  imports: readonly ImportDecl[],
  annotations: readonly RouteAnnotation[],
): SpringTypeContext | undefined {
  let marked = false;
  let verified = true;
  let prefixes: string[] = [""];
  let blocked = false;
  let heads: readonly string[] = [];
  const unread = hasUnreadAnnotations(annotations);
  if (unread) blocked = true;
  for (const annotation of annotations) {
    const simple = simpleName(annotation.name);
    const isStereotype = simple === "Controller";
    if (simple !== "RestController" && !isStereotype && simple !== "RequestMapping") continue;
    const evidence = annotationEvidence(imports, annotation.name, isStereotype ? STEREOTYPE : WEB);
    if (evidence === "foreign") continue;
    marked = true;
    if (evidence === "heuristic") verified = false;
    heads = headsOf(heads, annotation.name, evidence);
    if (simple !== "RequestMapping") continue;
    const { paths, dynamic } = literalPaths(pathArgument(annotation));
    if (dynamic) blocked = true;
    if (paths.length > 0) prefixes = paths;
  }
  return marked ? { imports, prefixes, verified, blocked, ...(unread ? { unread } : {}), heads } : undefined;
}

function verbsOf(annotation: RouteAnnotation): { readonly verbs: string[]; readonly dynamic: boolean } {
  const named = VERB_BY_ANNOTATION[simpleName(annotation.name)];
  if (named !== undefined) return { verbs: [named], dynamic: false };
  const verbs: string[] = [];
  let dynamic = false;
  for (const item of annotation.arguments["method"] ?? []) {
    const verb = item.kind === "name" ? simpleName(item.value).toUpperCase() : "";
    if (HTTP_VERBS.has(verb)) verbs.push(verb);
    else dynamic = true;
  }
  return { verbs: verbs.length === 0 && !dynamic ? ["ANY"] : verbs, dynamic };
}

/**
 * Routes of one member (a method or function) with its annotations. `handler` is the qualified name
 * of the member; `span` is used when an annotation has no position of its own.
 */
export function springMemberRoutes(
  context: SpringTypeContext,
  annotations: readonly RouteAnnotation[],
  handler: string,
  span: SourceSpan,
): SpringMemberRoutes {
  const routes: RouteDecl[] = [];
  const warnings: string[] = [];
  // A mapping that was not read may change the path or the verbs of the ones that were: the member has no route.
  if (hasUnreadAnnotations(annotations)) {
    warnings.push(`the annotations of ${handler} were not read completely, so its routes were not emitted`);
    return { routes, warnings };
  }
  for (const annotation of annotations) {
    const simple = simpleName(annotation.name);
    if (simple !== "RequestMapping" && VERB_BY_ANNOTATION[simple] === undefined) continue;
    const evidence = annotationEvidence(context.imports, annotation.name, WEB);
    if (evidence === "foreign") continue;
    if (context.blocked) {
      warnings.push(
        context.unread === true
          ? `the annotations of the class that holds ${handler} were not read completely, so its routes were not emitted`
          : `the class-level path of ${handler} is not a string literal, so its routes were not emitted`,
      );
      continue;
    }
    const { paths, dynamic } = literalPaths(pathArgument(annotation));
    if (dynamic) warnings.push(`a route path of ${handler} is not a string literal, so that route was not emitted`);
    const { verbs, dynamic: dynamicVerb } = verbsOf(annotation);
    if (dynamicVerb) warnings.push(`a request method of ${handler} is not a known HTTP method name, so that method was not emitted`);
    const memberPaths = paths.length === 0 && !dynamic ? [""] : paths;
    const classification = context.verified && evidence === "verified" ? "verified" : "heuristic";
    const heads = classification === "verified" ? headsOf(context.heads, annotation.name, evidence) : [];
    for (const prefix of context.prefixes) {
      for (const memberPath of memberPaths) {
        for (const verb of verbs) {
          if (routes.length >= MAX_ROUTES_PER_MEMBER) {
            warnings.push(`more than ${MAX_ROUTES_PER_MEMBER} routes were declared for ${handler}; the rest were not emitted`);
            return { routes, warnings };
          }
          routes.push({
            verb,
            path: joinRoutePaths(prefix, memberPath),
            handler: { kind: "symbol", qualifiedName: handler },
            framework: "spring",
            classification,
            ...(heads.length === 0 ? {} : { qualifiedHeads: heads }),
            line: annotation.line || span.startLine,
            endLine: annotation.endLine || span.endLine,
          });
        }
      }
    }
  }
  return { routes, warnings };
}
