/**
 * The Spring annotations of one declaration (a type or a method), read from the annotation data the language readers keep: the stereotype (`@Controller`, `@RestController`) and the
 * request mapping (`@RequestMapping` and its verb shortcuts, or `@HttpExchange` and its verb shortcuts, which Spring MVC also maps on the server). A composed annotation that the request
 * declares (an annotation type annotated with a mapping or a stereotype, its elements tied to the attributes of the mapping with `@AliasFor`) stands for what it is annotated with.
 * Everything rests on names and literal values; a value that is not a literal is `dynamic`, never guessed.
 */
import type { AnnotationElement, AnnotationItem, ImportDecl, OutlineFile, RouteAnnotation, SymbolDecl } from "../types.js";
import { annotationEvidence, headsOf, importIndex, literalPaths, pathArgument, UNKNOWN_ALIAS_TARGET, type AnnotationEvidence, type FrameworkPackages } from "./annotation-evidence.js";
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

/** The attribute names of the mapping annotations (`@RequestMapping`, the verb shortcuts, `@HttpExchange` and its shortcuts), without `value`: the names Spring 6.2 lets a composed annotation override by convention. */
const CONVENTION_NAMES: ReadonlySet<string> = new Set(["name", "path", "method", "params", "headers", "consumes", "produces", "version", "url", "contentType", "accept"]);
const CONVENTION_REASON =
  "an element of the composed annotation has the name of an attribute of a meta-annotation and no @AliasFor naming that meta-annotation: Spring 6.2 lets it override the attribute by convention, Spring 7 does not";
const ALIAS_REASON = "an @AliasFor of the composed annotation has a target that is not a literal, or its elements were not all read, so the attributes of the mapping may differ";
const POSITIONAL_REASON = "the arguments of the composed annotation are positional and cannot be tied to its elements, so the attributes of the mapping may differ";
/** An element of an annotation that a composed annotation sets through `@AliasFor(annotation = ..., attribute = ...)`: the annotation (simple name), the attribute and the value. */
interface Override {
  readonly annotation: string;
  readonly attribute: string;
  readonly items: readonly AnnotationItem[];
  /** The composed annotation whose element gives the value. */
  readonly from: string;
  /** True when the value is the default of that element (nothing that differs from it was written, here or in an annotation above). */
  readonly fromDefault: boolean;
}

/** What the composed annotations above a declaration set in the annotations below them (see `through`). */
interface Through {
  readonly overrides: readonly Override[];
  /** The names of the elements of the outermost composed annotation that no `@AliasFor` names a meta-annotation for: Spring 6.2 maps them by name (convention). */
  readonly convention: ReadonlySet<string>;
  readonly doubt?: string;
}

const DYNAMIC_ITEMS: readonly AnnotationItem[] = [{ kind: "dynamic" }];

/** The attribute that the name `attribute` of an `@AliasFor` stands for in a mapping annotation of the family `exchange` (`path` and `value` are one attribute; `url` and `value` are one of an exchange). */
function targetAttribute(attribute: string, exchange: boolean): string {
  if (exchange) return attribute === "value" || attribute === "url" ? "url" : attribute;
  return attribute === "value" || attribute === "path" ? "path" : attribute;
}

/** True when an override that names the annotation `named` sets an attribute of the mapping annotation `simple`: itself, or the mapping it is a shortcut of. */
function overrides(named: string, simple: string): boolean {
  if (named === simple) return true;
  if (named === "RequestMapping") return REQUEST_NAMES.has(simple);
  return named === "HttpExchange" && EXCHANGE_NAMES.has(simple);
}

/** The attributes of the mapping annotation `simple` as written (`written`) after the overrides of the composed annotations above it; `doubt` when one cannot be applied as is. */
function applyOverrides(simple: string, written: Readonly<Record<string, readonly AnnotationItem[]>>, through: Through | undefined): { readonly args: Readonly<Record<string, readonly AnnotationItem[]>>; readonly doubt?: string } {
  if (through === undefined || through.overrides.length === 0) return { args: written };
  const args: Record<string, readonly AnnotationItem[]> = { ...written };
  const exchange = EXCHANGE_NAMES.has(simple);
  let doubt: string | undefined;
  // The list holds the outermost annotation's overrides first. An attribute of the mapping that several annotations of a chain set takes the value of the outermost one (spring-core
  // `AnnotationTypeMapping.processAliases`: every alias of the chain maps to the first root attribute), so the innermost are applied first and the outermost last.
  for (const override of [...through.overrides].reverse()) {
    if (!overrides(override.annotation, simple)) continue;
    const attribute = targetAttribute(override.attribute, exchange);
    // A shortcut fixes the request method; an element that sets it takes the place of the shortcut's, which is not modelled.
    if (attribute === "method" && VERB_BY_ANNOTATION[simple] !== undefined) doubt = ALIAS_REASON;
    if (attribute === "path" || attribute === "url") {
      delete args["value"];
      delete args["path"];
      delete args["url"];
    }
    args[attribute] = override.items;
  }
  return { args, ...(doubt === undefined ? {} : { doubt }) };
}

/** The doubt of a mapping annotation `simple` reached through `through`: the one of the composed annotations above it, or a convention-based override of Spring 6.2 that may reach it. */
function mappingDoubt(through: Through | undefined, simple: string): string | undefined {
  if (through === undefined) return undefined;
  if (through.doubt !== undefined) return through.doubt;
  const attributes = EXCHANGE_NAMES.has(simple) ? EXCHANGE_ATTRIBUTES : REQUEST_ATTRIBUTES;
  return [...through.convention].some((name) => attributes.has(name)) ? CONVENTION_REASON : undefined;
}
const REQUEST_ATTRIBUTES: ReadonlySet<string> = new Set(["name", "path", "method", "params", "headers", "consumes", "produces", "version"]);
const EXCHANGE_ATTRIBUTES: ReadonlySet<string> = new Set(["url", "method", "contentType", "accept", "headers", "version"]);

/** An element of a composed annotation that is an `@AliasFor` of an attribute of a meta-annotation, with the value written for it (absent: not written). */
interface Candidate {
  readonly annotation: string;
  readonly attribute: string;
  readonly written: readonly AnnotationItem[] | undefined;
  readonly element: AnnotationElement;
  /** Set when an element of an annotation above gave this element its value through `@AliasFor`: the value was decided higher up, written or default. */
  readonly decided: { readonly from: string; readonly fromDefault: boolean } | undefined;
}

/** What `resolveMirrorSet` gives: the value, whether it is not certain, and whether it is the default of the element (or elements) that gave it. */
interface Resolved {
  readonly items: readonly AnnotationItem[];
  readonly doubt: boolean;
  readonly fromDefault: boolean;
}

/**
 * The key of the meta-annotation attribute that an element sets: elements with one key are implicit aliases of each other (spring-core `AliasFor`: attributes that override the same
 * attribute of a meta-annotation are a set of implicit aliases). `value` and `path` are one attribute of a request mapping, `value` and `url` one of an exchange.
 */
function mirrorKey(annotation: string, attribute: string): string {
  const exchange = EXCHANGE_NAMES.has(annotation);
  return `${annotation}\u0000${REQUEST_NAMES.has(annotation) || exchange ? targetAttribute(attribute, exchange) : attribute}`;
}

/** True when both lists are read completely and equal (a value that is not a literal equals nothing). */
function sameItems(first: readonly AnnotationItem[], second: readonly AnnotationItem[]): boolean {
  return first.length === second.length && first.every((item, at) => {
    const other = second[at];
    return item.kind !== "dynamic" && other !== undefined && other.kind !== "dynamic" && item.kind === other.kind && item.value === other.value;
  });
}

/**
 * The value that a set of implicit aliases gives the meta-annotation attribute (spring-core `AnnotationTypeMapping.MirrorSets.MirrorSet.resolve`): the value that was written and is not
 * the default of its element; the default when nothing was; two different written values fail at startup, which is a `doubt`. A single element is its own set. Defaults that differ or
 * are unknown make the answer a `doubt` too. An element that an annotation above sets through `@AliasFor` is in the alias chain of every element of its set (`processAliases` maps the
 * whole chain to the first attribute of the root, `TypeMappedAnnotation.getValue` reads that attribute's written or default value), so its value decides the set, also when it equals the
 * default of the element; the values written for the other elements of the set do not count (two written values that clash are still a startup failure, so a `doubt`).
 */
function resolveMirrorSet(members: readonly Candidate[]): Resolved {
  const only = members[0] as Candidate;
  const isDefault = (member: Candidate): boolean => {
    if (member.decided !== undefined) return member.decided.fromDefault;
    return member.written === undefined || (member.element.default !== undefined && sameItems(member.written, member.element.default));
  };
  if (members.length === 1) return { items: only.written ?? only.element.default ?? DYNAMIC_ITEMS, doubt: false, fromDefault: isDefault(only) };
  const set: AnnotationItem[][] = [];
  const decided: Candidate[] = [];
  for (const member of members) {
    const items = member.written;
    if (items === undefined) continue;
    if (member.decided !== undefined) {
      decided.push(member);
      continue;
    }
    const fallback = member.element.default;
    if (fallback !== undefined && sameItems(items, fallback)) continue;
    set.push([...items]);
  }
  if (decided.length > 0) {
    // The attribute of the root that the alias chain ends at decides: a value that differs from its default wins over a default, and values that come from different annotations are not told apart.
    const explicit = decided.filter((member) => member.decided?.fromDefault !== true);
    const pool = explicit.length > 0 ? explicit : decided;
    const first = pool[0] as Candidate;
    const items = first.written as readonly AnnotationItem[];
    const clash = set.some((other) => !sameItems(set[0] as AnnotationItem[], other));
    const doubt = clash || pool.some((other) => !sameItems(items, other.written as readonly AnnotationItem[])) || decided.some((other) => other.decided?.from !== first.decided?.from);
    return { items, doubt, fromDefault: explicit.length === 0 };
  }
  const defaults = members.map((member) => member.element.default);
  if (set.length === 0) {
    const common = defaults[0];
    const agree = common !== undefined && defaults.every((other) => other !== undefined && sameItems(common, other));
    return { items: common ?? DYNAMIC_ITEMS, doubt: !agree, fromDefault: true };
  }
  const chosen = set[0] as AnnotationItem[];
  return { items: chosen, doubt: set.some((other) => !sameItems(chosen, other)), fromDefault: false };
}

/**
 * What the elements of the composed annotation `target` set when it is used with the arguments `written` and the overrides `outer` of the annotations above it (spring-core
 * `AnnotationTypeMapping`, `@AliasFor`): the value of an element is the one written, or the one an annotation above overrides it with, or its default; an element with an
 * `@AliasFor(annotation = X.class, attribute = "y")` gives that value to the attribute `y` of the meta-annotation `X`, whether it was written or not; an element with an `@AliasFor` that
 * names no annotation is a mirror of another element of the same annotation, and the two have one value. A convention-based override (an element that has the name of an attribute of a
 * meta-annotation and no `@AliasFor` that names it) exists in Spring 6.2 and not in 7, so a route that rests on one is capped.
 */
function throughComposed(target: SymbolEntry, written: Readonly<Record<string, readonly AnnotationItem[]>>, outer: Through | undefined, root: boolean): Through {
  const elements: readonly AnnotationElement[] = target.symbol.annotationElements ?? [];
  let doubt = outer?.doubt;
  if (target.symbol.annotationElementsCut === true) doubt ??= ALIAS_REASON;
  const values = new Map<string, readonly AnnotationItem[]>();
  for (const [name, items] of Object.entries(written)) values.set(name, items);
  // An outer annotation that overrides an element of this one gives it its value; of several, the outermost wins (see `applyOverrides`).
  const decided = new Map<string, { readonly from: string; readonly fromDefault: boolean }>();
  for (const override of [...(outer?.overrides ?? [])].reverse()) {
    if (override.annotation !== target.symbol.name) continue;
    values.set(override.attribute, override.items);
    decided.set(override.attribute, { from: override.from, fromDefault: override.fromDefault });
  }
  // The unnamed argument of a Kotlin annotation is the first parameter, whatever its name; it is the `value` of a Java one.
  const positional = values.get("value");
  if (target.file.language === "kotlin" && positional !== undefined && !elements.some((element) => element.name === "value")) {
    const first = elements[0];
    if (first !== undefined && (elements.length === 1 || positional.length === 1)) {
      values.delete("value");
      values.set(first.name, positional);
    } else doubt ??= POSITIONAL_REASON;
  }
  for (const element of elements) {
    const alias = element.alias;
    if (alias === undefined || alias.annotation !== undefined) continue;
    const mirror = alias.attribute;
    if (mirror === undefined || mirror === UNKNOWN_ALIAS_TARGET) {
      doubt ??= ALIAS_REASON;
      continue;
    }
    const own = values.get(element.name);
    const other = values.get(mirror);
    if (own !== undefined && other === undefined) values.set(mirror, own);
    else if (other !== undefined && own === undefined) values.set(element.name, other);
  }
  const candidates: Candidate[] = [];
  const convention = new Set<string>();
  for (const element of elements) {
    const alias = element.alias;
    if (root && element.name !== "value" && CONVENTION_NAMES.has(element.name) && alias?.annotation === undefined) convention.add(element.name);
    if (alias?.annotation === undefined) continue;
    if (alias.annotation === UNKNOWN_ALIAS_TARGET || alias.attribute === UNKNOWN_ALIAS_TARGET) {
      doubt ??= ALIAS_REASON;
      continue;
    }
    const written = values.get(element.name);
    candidates.push({ annotation: lastSegment(alias.annotation), attribute: alias.attribute ?? element.name, written, element, decided: decided.get(element.name) });
  }
  const found: Override[] = [];
  const grouped = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const key = mirrorKey(candidate.annotation, candidate.attribute);
    const list = grouped.get(key);
    if (list === undefined) grouped.set(key, [candidate]);
    else list.push(candidate);
  }
  for (const members of grouped.values()) {
    const first = members[0] as Candidate;
    const resolved = resolveMirrorSet(members);
    if (resolved.doubt) doubt ??= ALIAS_REASON;
    found.push({ annotation: first.annotation, attribute: first.attribute, items: resolved.items, from: target.symbol.name, fromDefault: resolved.fromDefault });
  }
  // The names of the elements of the types below the root that the root may set by convention are found where each type is read (`scanAnnotations`).
  return { overrides: [...(outer?.overrides ?? []), ...found], convention: root ? convention : (outer?.convention ?? new Set<string>()), ...(doubt === undefined ? {} : { doubt }) };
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
export function scanAnnotations(index: SymbolIndex, from: SymbolEntry, annotations: readonly RouteAnnotation[], depth = 0, visiting: ReadonlySet<SymbolDecl> = new Set(), through?: Through): Scan {
  const known = depth === 0 ? SCANS.get(annotations) : undefined;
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
          const applied = applyOverrides(simple, annotation.arguments, through);
          const doubt = applied.doubt ?? mappingDoubt(through, simple);
          const found: Mapping = { family: REQUEST_NAMES.has(simple) ? "request" : "exchange", simple, args: applied.args, evidence, heads, use: annotation, file, ...(doubt === undefined ? {} : { doubt }) };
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
    const next = throughComposed(target.entry, annotation.arguments, through, through === undefined);
    // Spring 6.2: an element of the outermost composed annotation that has the name of an element of a composed annotation below it overrides that one too.
    const names = new Set((target.entry.symbol.annotationElements ?? []).map((element) => element.name));
    const crossed = through !== undefined && [...through.convention].some((name) => names.has(name));
    const inner = scanAnnotations(index, target.entry, meta, depth + 1, new Set([...visiting, target.entry.symbol]), crossed && next.doubt === undefined ? { ...next, doubt: CONVENTION_REASON } : next);
    const base = inner.mapping ?? undefined;
    if (base !== undefined) {
      const composed: Mapping = { ...base, heads: [], use: annotation, file };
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
