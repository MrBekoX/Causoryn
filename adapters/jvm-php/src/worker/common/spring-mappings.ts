/**
 * The Spring annotations of one declaration (a type or a method), read from the annotation data the language readers keep: the stereotype (`@Controller`, `@RestController`) and the
 * request mapping (`@RequestMapping` and its verb shortcuts, or `@HttpExchange` and its verb shortcuts, which Spring MVC also maps on the server). A composed annotation that the request
 * declares (an annotation type annotated with a mapping or a stereotype, its elements tied to the attributes of the mapping with `@AliasFor`) stands for what it is annotated with.
 * Everything rests on names and literal values; a value that is not a literal is `dynamic`, never guessed.
 */
import type { AnnotationItem, OutlineFile, RouteAnnotation, SymbolDecl } from "../types.js";
import { annotationEvidence, headsOf, literalPaths, pathArgument, type AnnotationEvidence } from "./annotation-evidence.js";
import { buildTemplate, evaluate, type Template } from "./spring-alias.js";
import { MIRROR_REASON, MULTIPLE_REASON, TypeTable, canonicalSimple, lastSegment, packagesOf, type Items } from "./spring-types.js";
import { resolveAnnotation } from "./test-annotations.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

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
  /** Set when the attributes of the mapping rest on a composed annotation read in a way that the Spring versions do not agree on, or that is not modelled: the route is `heuristic`, with this reason. */
  readonly doubt?: string;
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

function weaker(first: AnnotationEvidence, second: AnnotationEvidence): AnnotationEvidence {
  return first === "verified" && second === "verified" ? "verified" : "heuristic";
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

/** The mapping annotations of one composed annotation type, read once: the alias graph does not depend on how the annotation is written. */
const TEMPLATES = new WeakMap<SymbolDecl, { readonly table: TypeTable; readonly template: Template }>();

/**
 * The request mapping and the exchange mapping that the composed annotation `annotation` (of the type `target`) stands for, with the attributes that the elements written on it set (see
 * `spring-alias.ts`); `undefined` for a family that the annotation does not reach.
 */
function composedMappings(index: SymbolIndex, target: SymbolEntry, annotation: RouteAnnotation, file: OutlineFile): { readonly request?: Mapping; readonly exchange?: Mapping } {
  let built = TEMPLATES.get(target.symbol);
  if (built === undefined) {
    const table = new TypeTable(index);
    built = { table, template: buildTemplate(table, table.declared(target)) };
    TEMPLATES.set(target.symbol, built);
  }
  const { table, template } = built;
  const make = (node: NonNullable<Template["request"]>, family: "request" | "exchange"): Mapping => {
    const { args, doubt } = evaluate(table, template, node, annotation.arguments, [family === "request" ? "path" : "url", "method"]);
    return { family, simple: family === "request" ? "RequestMapping" : "HttpExchange", args, evidence: template.evidence, heads: [], use: annotation, file, ...(doubt === undefined ? {} : { doubt }) };
  };
  return { ...(template.request === undefined ? {} : { request: make(template.request, "request") }), ...(template.exchange === undefined ? {} : { exchange: make(template.exchange, "exchange") }) };
}

/** The mapping that a direct mapping annotation stands for: `value` and `path` (or `url`) are one attribute, so two that differ are a doubt (Spring fails at startup). */
function directMapping(simple: string, annotation: RouteAnnotation, evidence: AnnotationEvidence, heads: readonly string[], file: OutlineFile): Mapping {
  const family = REQUEST_NAMES.has(simple) ? "request" : "exchange";
  const first = annotation.arguments["value"];
  const second = annotation.arguments[family === "request" ? "path" : "url"];
  const clash = first !== undefined && second !== undefined && !sameLiterals(first, second);
  return { family, simple, args: annotation.arguments, evidence, heads, use: annotation, file, ...(clash ? { doubt: MIRROR_REASON } : {}) };
}

function sameLiterals(first: Items, second: Items): boolean {
  return first.length === second.length && first.every((item, at) => {
    const other = second[at];
    return item.kind !== "dynamic" && other !== undefined && other.kind !== "dynamic" && item.kind === other.kind && item.value === other.value;
  });
}

/**
 * What the annotations of the declaration `from` say. `depth` and `visiting` stop at a composed annotation that is annotated with itself, and at one nested more deeply than Spring programs go.
 * Only the composed annotations on the declaration itself (depth 0) give a mapping: the mapping of a composed annotation is read for the whole alias graph at once, not level by level; the
 * levels below are read for the stereotype they may carry.
 */
export function scanAnnotations(index: SymbolIndex, from: SymbolEntry, annotations: readonly RouteAnnotation[], depth = 0, visiting: ReadonlySet<SymbolDecl> = new Set()): Scan {
  const known = depth === 0 ? SCANS.get(annotations) : undefined;
  if (known !== undefined) return known;
  const file = from.file;
  const requests: Mapping[] = [];
  const exchanges: Mapping[] = [];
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
        else if (depth === 0) (REQUEST_NAMES.has(simple) ? requests : exchanges).push(directMapping(simple, annotation, evidence, heads, file));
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
    const targetDoubt =
      target.ambiguous === true
        ? "more than one annotation type of this name is declared in the request"
        : target.open === true
          ? "a supertype outside the request may declare a nearer annotation type of this name"
          : target.byWildcard === true && index.settings.incomplete === true
            ? "the request is incomplete; a closer annotation type of this name may be in a file that was not analyzed"
            : inner.unread
              ? "some meta-annotations of the composed annotation were not read completely"
              : undefined;
    if (depth === 0) {
      const composed = composedMappings(index, target.entry, annotation, file);
      const weaken = (mapping: Mapping | undefined): Mapping | undefined =>
        mapping === undefined || targetDoubt === undefined ? mapping : { ...mapping, evidence: "heuristic", doubt: mapping.doubt ?? targetDoubt };
      const req = weaken(composed.request);
      const ex = weaken(composed.exchange);
      if (req !== undefined) requests.push(req);
      if (ex !== undefined) exchanges.push(ex);
    }
    if (inner.stereotype !== undefined) {
      const evidence = targetDoubt === undefined ? inner.stereotype.evidence : "heuristic";
      stereotype = { evidence: weaker(stereotype?.evidence ?? "verified", evidence), heads: [...(stereotype?.heads ?? []), ...inner.stereotype.heads] };
    }
  }
  // Spring uses the first of the mapping annotations it finds (`createRequestMappingInfo`); of several, which one is first is not modelled.
  const first = requests[0] ?? exchanges[0];
  const several = requests.length > 1 || (requests.length === 0 && exchanges.length > 1);
  const found = first === undefined || !several ? first : { ...first, doubt: first.doubt ?? MULTIPLE_REASON };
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
