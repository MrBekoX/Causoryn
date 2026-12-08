/**
 * What the imports of a file say about an annotation name, and the readers of the literal values of annotations that the route and test resolvers share. The module is language neutral: it
 * works over annotation data (names and literal argument values) and the imports of a file, never over syntax-tree nodes, so the Java and the Kotlin analyzers share one implementation.
 */
import type { AnnotationItem, ImportDecl, RouteAnnotation } from "../types.js";

export type { AnnotationItem, RouteAnnotation } from "../types.js";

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

/** The target of an `@AliasFor` that is written but is not a literal (a constant, an expression): it names some annotation or attribute, which is not known. */
export const UNKNOWN_ALIAS_TARGET = "?";

/** The `@AliasFor` of an element from the arguments of the annotation: `annotation = X.class`, and `attribute = "name"` (or the `value` that stands for it). A target that is not a literal is `UNKNOWN_ALIAS_TARGET`. */
export function aliasOf(args: Readonly<Record<string, readonly AnnotationItem[]>>): { readonly annotation?: string; readonly attribute?: string } {
  const annotationItems = args["annotation"];
  const attributeItems = args["attribute"] ?? args["value"];
  const annotation = annotationItems === undefined ? undefined : annotationItems.length === 1 && annotationItems[0]?.kind === "class" ? annotationItems[0].value : UNKNOWN_ALIAS_TARGET;
  const attribute = attributeItems === undefined ? undefined : attributeItems.length === 1 && attributeItems[0]?.kind === "string" ? attributeItems[0].value : UNKNOWN_ALIAS_TARGET;
  return { ...(annotation === undefined ? {} : { annotation }), ...(attribute === undefined ? {} : { attribute }) };
}
