/**
 * The Spring annotations of one declaration (a type or a method), read from the annotation data the language readers keep: the stereotype (`@Controller`, `@RestController`) and the
 * request mapping (`@RequestMapping` and its verb shortcuts, or `@HttpExchange` and its verb shortcuts, which Spring MVC also maps on the server). A composed annotation that the request
 * declares (an annotation type annotated with a mapping or a stereotype, its elements tied to the attributes of the mapping with `@AliasFor`) stands for what it is annotated with.
 * Everything rests on names and literal values; a value that is not a literal is `dynamic`, never guessed.
 */
import type { AnnotationItem, AttributeAlias, ImportDecl, OutlineFile, RouteAnnotation, SymbolDecl } from "../types.js";
import { annotationEvidence, headsOf, importIndex, literalPaths, pathArgument, type AnnotationEvidence, type FrameworkPackages } from "./annotation-evidence.js";
import { resolveAnnotation } from "./test-annotations.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

const WEB: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.web.bind.annotation"] };
const STEREOTYPE: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.stereotype"] };
const EXCHANGE: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.web.service.annotation"] };

/** The verb that a shortcut annotation fixes. */
const VERB_BY_ANNOTATION: Readonly<Record<string, string>> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  DeleteMapping: "DELETE",
  PatchMapping: "PATCH",
  GetExchange: "GET",
  PostExchange: "POST",
  PutExchange: "PUT",
  DeleteExchange: "DELETE",
  PatchExchange: "PATCH",
};
const REQUEST_NAMES: ReadonlySet<string> = new Set(["RequestMapping", "GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping"]);
const EXCHANGE_NAMES: ReadonlySet<string> = new Set(["HttpExchange", "GetExchange", "PostExchange", "PutExchange", "DeleteExchange", "PatchExchange"]);
const HTTP_VERBS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE"]);
/** Most levels of composed annotations that are followed. */
const MAX_COMPOSED_DEPTH = 4;

/** A request mapping read from an annotation, possibly through a composed one. */
export interface Mapping {
  readonly family: "request" | "exchange";
  /** The simple name of the mapping annotation (`GetMapping`, `RequestMapping`, `GetExchange`, ...). */
  readonly simple: string;
  /** The attributes of the mapping annotation after the aliases of a composed annotation were applied. */
  readonly args: Readonly<Record<string, readonly AnnotationItem[]>>;
  readonly evidence: AnnotationEvidence;
  /** The first segments of the qualified names that proved it (see `RouteDecl.qualifiedHeads`). */
  readonly heads: readonly string[];
  /** The annotation as it is written on the declaration (the line of the route). */
  readonly use: RouteAnnotation;
  readonly file: OutlineFile;
}

/** What the annotations of one declaration say. */
export interface Scan {
  /** The first request mapping, and the first exchange mapping when the declaration has no request mapping. */
  readonly mapping?: Mapping;
  /** Set when the declaration is annotated with a stereotype (directly or through a composed annotation): `verified` when every stereotype is proven. */
  readonly stereotype?: { readonly evidence: AnnotationEvidence; readonly heads: readonly string[] };
  /** True when the list of annotations was not read completely: a mapping or a stereotype may be among the annotations that were not read. */
  readonly unread: boolean;
}

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** The simple name that an annotation written as `written` stands for after the imports (an alias import names another simple name). */
function canonicalSimple(imports: readonly ImportDecl[], written: string): string {
  if (written.includes(".")) return lastSegment(written);
  const target = importIndex(imports).explicit.get(written);
  return target === undefined ? written : lastSegment(target);
}

function packagesOf(simple: string): FrameworkPackages {
  return simple === "Controller" ? STEREOTYPE : EXCHANGE_NAMES.has(simple) ? EXCHANGE : WEB;
}

function weaker(first: AnnotationEvidence, second: AnnotationEvidence): AnnotationEvidence {
  return first === "verified" && second === "verified" ? "verified" : "heuristic";
}

/** The attributes of `meta` after the elements of the composed annotation `composed` (an annotation type of the request) were applied to the ones they are aliases of. */
function applyAliases(meta: Mapping, aliases: readonly AttributeAlias[], use: RouteAnnotation): Readonly<Record<string, readonly AnnotationItem[]>> {
  const args: Record<string, readonly AnnotationItem[]> = { ...meta.args };
  for (const alias of aliases) {
    if (alias.annotation !== undefined && lastSegment(alias.annotation) !== meta.simple) continue;
    const given = use.arguments[alias.element];
    if (given === undefined) continue;
    const attribute = alias.attribute ?? alias.element;
    if (attribute === "path" || attribute === "value") {
      delete args["value"];
      args["path"] = given;
    } else args[attribute] = given;
  }
  return args;
}

const SCANS = new WeakMap<readonly RouteAnnotation[], Scan>();
const TYPE_NAMES = new WeakMap<SymbolIndex, ReadonlySet<string>>();

/** The simple names of the annotation types that the request declares: the only names a composed annotation can have. */
function annotationTypeNames(index: SymbolIndex): ReadonlySet<string> {
  let names = TYPE_NAMES.get(index);
  if (names === undefined) {
    const found = new Set<string>();
    for (const file of index.files) for (const symbol of file.symbols) if (symbol.annotationType === true) found.add(symbol.name);
    names = found;
    TYPE_NAMES.set(index, names);
  }
  return names;
}

/**
 * What the annotations of the declaration `from` say. `depth` and `visiting` stop at a composed annotation that is annotated with itself, and at one nested more deeply than Spring programs go.
 */
export function scanAnnotations(index: SymbolIndex, from: SymbolEntry, annotations: readonly RouteAnnotation[], depth = 0, visiting: ReadonlySet<SymbolDecl> = new Set()): Scan {
  const known = SCANS.get(annotations);
  if (known !== undefined) return known;
  const file = from.file;
  let mapping: Mapping | undefined;
  let exchange: Mapping | undefined;
  let stereotype: { evidence: AnnotationEvidence; heads: readonly string[] } | undefined;
  let unread = false;
  for (const annotation of annotations) {
    if (annotation.name.startsWith("\u0000")) {
      unread = true;
      continue;
    }
    const simple = canonicalSimple(file.imports, annotation.name);
    const isMapping = REQUEST_NAMES.has(simple) || EXCHANGE_NAMES.has(simple);
    const isStereotype = simple === "Controller" || simple === "RestController";
    if (isMapping || isStereotype) {
      const evidence = annotationEvidence(file.imports, annotation.name, packagesOf(simple));
      if (evidence !== "foreign") {
        const heads = headsOf([], annotation.name, evidence);
        if (isStereotype) stereotype = { evidence: weaker(stereotype?.evidence ?? "verified", evidence), heads: [...(stereotype?.heads ?? []), ...heads] };
        else {
          const found: Mapping = { family: REQUEST_NAMES.has(simple) ? "request" : "exchange", simple, args: annotation.arguments, evidence, heads, use: annotation, file };
          if (found.family === "request") mapping ??= found;
          else exchange ??= found;
        }
        continue;
      }
    }
    // A composed annotation: an annotation type of the request that is annotated with a mapping or a stereotype.
    if (depth >= MAX_COMPOSED_DEPTH || !annotationTypeNames(index).has(simple)) continue;
    const target = resolveAnnotation(index, from, annotation.name, file.imports);
    if (target.kind !== "declared" || target.entry.symbol.annotationType !== true || visiting.has(target.entry.symbol)) continue;
    const meta = target.entry.symbol.annotations;
    if (meta === undefined) continue;
    const inner = scanAnnotations(index, target.entry, meta, depth + 1, new Set([...visiting, target.entry.symbol]));
    const base = inner.mapping ?? undefined;
    if (base !== undefined) {
      const composed: Mapping = { ...base, args: applyAliases(base, target.entry.symbol.attributeAliases ?? [], annotation), heads: [], use: annotation, file };
      if (composed.family === "request") mapping ??= composed;
      else exchange ??= composed;
    }
    if (inner.stereotype !== undefined) stereotype = { evidence: weaker(stereotype?.evidence ?? "verified", inner.stereotype.evidence), heads: [...(stereotype?.heads ?? []), ...inner.stereotype.heads] };
  }
  const found = mapping ?? exchange;
  const scan: Scan = { ...(found === undefined ? {} : { mapping: found }), ...(stereotype === undefined ? {} : { stereotype }), unread };
  if (depth === 0) SCANS.set(annotations, scan);
  return scan;
}

/** The literal request methods of a mapping, and whether one of them is not a known HTTP method name. */
export function verbsOfMapping(mapping: Mapping): { readonly verbs: string[]; readonly dynamic: boolean } {
  const named = VERB_BY_ANNOTATION[mapping.simple];
  if (named !== undefined) return { verbs: [named], dynamic: false };
  const verbs: string[] = [];
  let dynamic = false;
  for (const item of mapping.args["method"] ?? []) {
    const verb = item.kind === "name" || item.kind === "string" ? lastSegment(item.value).toUpperCase() : "";
    if (HTTP_VERBS.has(verb)) verbs.push(verb);
    else dynamic = true;
  }
  return { verbs, dynamic };
}

/** The paths of a mapping (`value` and `path` are aliases; `url` is the alias of an exchange), and whether one of them is not a literal. */
export function pathsOfMapping(mapping: Mapping): { readonly paths: string[]; readonly dynamic: boolean } {
  const items = pathArgument({ ...mapping.use, arguments: mapping.args }) ?? mapping.args["url"];
  return literalPaths(items);
}
