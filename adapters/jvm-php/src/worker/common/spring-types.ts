/**
 * The annotation types that a composed Spring annotation is built from, as the alias algorithm of spring-core (`AnnotationTypeMapping`, see `spring-alias.ts`) sees them: each type has its
 * attributes (sorted by name, as `AttributeMethods` sorts them), the default of each, the `@AliasFor` of each, and the annotations written on it. Two kinds of type exist: the annotation types that
 * the request declares, read from the elements and annotations the language readers keep, and the mapping annotations of the framework (`@RequestMapping`, `@HttpExchange` and their shortcuts),
 * whose attributes are written down here from spring-web 6.2.19 and 7.1.0 (the two versions agree except for the attribute `version`, which 6.2 lacks and nothing here reads).
 * An annotation type that is neither is outside the request: the algorithm cannot see into it, and every place where that matters is a doubt (see `TypeTable.doubt`).
 */
import type { AnnotationElement, AnnotationItem, ImportDecl } from "../types.js";
import { annotationEvidence, importIndex, type AnnotationEvidence, type FrameworkPackages } from "./annotation-evidence.js";
import { resolveAnnotation } from "./test-annotations.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

export type Items = readonly AnnotationItem[];
export type Written = Readonly<Record<string, Items>>;

export const WEB: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.web.bind.annotation"] };
export const STEREOTYPE: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.stereotype"] };
export const EXCHANGE: FrameworkPackages = { prefixes: ["org.springframework."], packages: ["org.springframework.web.service.annotation"] };

export const ALIAS_REASON = "an @AliasFor of the composed annotation has a target that is not a literal, or its elements were not all read, so the attributes of the mapping may differ";
export const CONVENTION_REASON =
  "an element of the composed annotation has the name of an attribute of a meta-annotation and no @AliasFor naming that meta-annotation: Spring 6.2 lets it override the attribute by convention, Spring 7 does not";
export const POSITIONAL_REASON = "the arguments of the composed annotation are positional and cannot be tied to its elements, so the attributes of the mapping may differ";
export const MIRROR_REASON =
  "the elements of the composed annotations that alias one attribute of the mapping hold values that are not told apart (values that differ, a default that is not a literal, or aliases that Spring rejects), so the path or the request method may differ";
export const OUTSIDE_REASON = "a composed annotation is aliased to, or annotated with, an annotation that the request does not declare, so the attributes of the mapping may differ";
export const MULTIPLE_REASON = "more than one annotation of the declaration stands for a request mapping, and Spring uses the first one it finds (it only logs the others), so the mapping that is used may differ";

export function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** The simple name that an annotation written as `written` stands for after the imports (an alias import names another simple name). */
export function canonicalSimple(imports: readonly ImportDecl[], written: string): string {
  if (written.includes(".")) return lastSegment(written);
  const target = importIndex(imports).explicit.get(written);
  return target === undefined ? written : lastSegment(target);
}

const REQUEST_SHORTCUTS: readonly string[] = ["GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping"];
const EXCHANGE_SHORTCUTS: readonly string[] = ["GetExchange", "PostExchange", "PutExchange", "DeleteExchange", "PatchExchange"];
const VERBS: Readonly<Record<string, string>> = { Get: "GET", Post: "POST", Put: "PUT", Delete: "DELETE", Patch: "PATCH" };

/** The simple names of the mapping annotations of the framework. */
export const FRAMEWORK_MAPPINGS: ReadonlySet<string> = new Set(["RequestMapping", "HttpExchange", ...REQUEST_SHORTCUTS, ...EXCHANGE_SHORTCUTS]);

export function packagesOf(simple: string): FrameworkPackages {
  return simple === "Controller" ? STEREOTYPE : simple.endsWith("Exchange") ? EXCHANGE : WEB;
}

/** One attribute of an annotation type. */
export interface Attr {
  readonly name: string;
  /** The identity of the attribute: the type and the name. */
  readonly key: string;
  /** The default as written; absent when the attribute has none or the reader did not keep it. */
  readonly def: Items | undefined;
  /** The `@AliasFor` of the attribute as written (a framework type names the simple name of the framework annotation). */
  readonly alias: AnnotationElement["alias"] | undefined;
}

/** An annotation written on a type: the annotation type it stands for and its arguments (by the names of the attributes of that type). */
export interface MetaUse {
  readonly type: TypeInfo;
  readonly written: Written;
}

export interface TypeInfo {
  readonly key: string;
  readonly simple: string;
  /** Set on the two types the request mapping is read from. */
  readonly role?: "request" | "exchange";
  readonly attrs: readonly Attr[];
  /** The first parameter of a Kotlin annotation class, which an unnamed argument stands for. */
  readonly first: Attr | undefined;
  readonly kotlin: boolean;
  readonly entry?: SymbolEntry;
}

const text = (value: string): Items => [{ kind: "string", value }];
const NONE: Items = [];

interface Spec {
  readonly name: string;
  readonly def: Items;
  readonly alias?: AnnotationElement["alias"];
}

function specsOf(...rows: readonly (readonly [string, Items, AnnotationElement["alias"]?])[]): readonly Spec[] {
  return rows.map(([name, def, alias]) => ({ name, def, ...(alias === undefined ? {} : { alias }) }));
}

const REQUEST_ATTRIBUTES: readonly [string, Items][] = [
  ["name", text("")],
  ["value", NONE],
  ["path", NONE],
  ["params", NONE],
  ["headers", NONE],
  ["consumes", NONE],
  ["produces", NONE],
  ["version", text("")],
];

/** The attributes of each mapping annotation of the framework with their defaults and aliases (spring-web `RequestMapping`, `GetMapping` ..., `HttpExchange`, `GetExchange` ...). */
function frameworkSpecs(simple: string): readonly Spec[] {
  if (simple === "RequestMapping") {
    return specsOf(["method", NONE], ["name", text("")], ["value", NONE, { attribute: "path" }], ["path", NONE, { attribute: "value" }], ["params", NONE], ["headers", NONE], ["consumes", NONE], ["produces", NONE], ["version", text("")]);
  }
  if (simple === "HttpExchange") {
    return specsOf(["value", text(""), { attribute: "url" }], ["url", text(""), { attribute: "value" }], ["method", text("")], ["contentType", text("")], ["accept", NONE], ["headers", NONE], ["version", text("")]);
  }
  if (REQUEST_SHORTCUTS.includes(simple)) return specsOf(...REQUEST_ATTRIBUTES.map(([name, def]): [string, Items, AnnotationElement["alias"]] => [name, def, { annotation: "RequestMapping", attribute: name }]));
  const names = simple === "GetExchange" ? ["value", "url", "accept", "version"] : ["value", "url", "contentType", "accept", "headers", "version"];
  return specsOf(...names.map((name): [string, Items, AnnotationElement["alias"]] => [name, name === "accept" || name === "headers" ? NONE : text(""), { annotation: "HttpExchange", attribute: name }]));
}

/** The annotation a shortcut is annotated with: `@RequestMapping(method = RequestMethod.GET)`, `@HttpExchange(method = "GET")`. */
function frameworkMeta(simple: string): { readonly target: string; readonly written: Written } | undefined {
  const verb = VERBS[simple.replace(/(Mapping|Exchange)$/u, "")];
  if (verb === undefined) return undefined;
  if (REQUEST_SHORTCUTS.includes(simple)) return { target: "RequestMapping", written: { method: [{ kind: "name", value: `RequestMethod.${verb}` }] } };
  return { target: "HttpExchange", written: { method: text(verb) } };
}

function sorted(attrs: readonly Attr[]): readonly Attr[] {
  return [...attrs].sort((first, second) => (first.name < second.name ? -1 : first.name > second.name ? 1 : 0));
}

/** The annotation types of one composed annotation, and the doubts met while reading them. One table serves one composed annotation. */
export class TypeTable {
  private readonly types = new Map<string, TypeInfo>();
  private readonly metas = new Map<string, readonly MetaUse[]>();
  private readonly targets = new Map<string, Map<string, readonly Attr[]>>();
  /** The first doubt met; the mapping that rests on the table is `heuristic` with it as the reason. */
  doubtful: string | undefined;
  /** The weakest evidence of the framework annotation names that were read. */
  evidence: AnnotationEvidence = "verified";

  constructor(private readonly index: SymbolIndex) {}

  doubt(reason: string): void {
    this.doubtful ??= reason;
  }

  framework(simple: string): TypeInfo {
    const known = this.types.get(`fw:${simple}`);
    if (known !== undefined) return known;
    const key = `fw:${simple}`;
    const attrs = sorted(frameworkSpecs(simple).map((spec): Attr => ({ name: spec.name, key: `${key}#${spec.name}`, def: spec.def, alias: spec.alias })));
    const role = simple === "RequestMapping" ? "request" : simple === "HttpExchange" ? "exchange" : undefined;
    const info: TypeInfo = { key, simple, ...(role === undefined ? {} : { role }), attrs, first: undefined, kotlin: false };
    this.types.set(key, info);
    return info;
  }

  declared(entry: SymbolEntry): TypeInfo {
    const key = `${entry.file.path}\u0000${entry.symbol.qualifiedName}`;
    const known = this.types.get(key);
    if (known !== undefined) return known;
    const elements = entry.symbol.annotationElements ?? [];
    if (entry.symbol.annotationElementsCut === true) this.doubt(ALIAS_REASON);
    const attrs = sorted(elements.map((element): Attr => ({ name: element.name, key: `${key}#${element.name}`, def: element.default, alias: element.alias })));
    const first = attrs.find((attr) => attr.name === elements[0]?.name);
    const info: TypeInfo = { key, simple: entry.symbol.name, attrs, first, kotlin: entry.file.language === "kotlin", entry };
    this.types.set(key, info);
    return info;
  }

  /** What the annotation written `name` in the scope of `owner` stands for: a framework mapping annotation, a type of the request, or `undefined` (a type outside the request). */
  resolve(owner: SymbolEntry, name: string): TypeInfo | undefined {
    const simple = canonicalSimple(owner.file.imports, name);
    if (FRAMEWORK_MAPPINGS.has(simple)) {
      const evidence = annotationEvidence(owner.file.imports, name, packagesOf(simple));
      if (evidence !== "foreign") {
        if (evidence === "heuristic") this.evidence = "heuristic";
        return this.framework(simple);
      }
    }
    const found = resolveAnnotation(this.index, owner, name, owner.file.imports);
    return found.kind === "declared" && found.entry.symbol.annotationType === true ? this.declared(found.entry) : undefined;
  }

  /** The arguments of an annotation of `type`, by the name of the attribute they set: an unnamed argument is `value`, or the first parameter of a Kotlin annotation class that has no `value`. */
  normalise(type: TypeInfo, written: Written): Written {
    const positional = written["value"];
    if (!type.kotlin || positional === undefined || type.attrs.some((attr) => attr.name === "value")) return written;
    const first = type.first;
    if (first === undefined || !(type.attrs.length === 1 || positional.length === 1)) {
      this.doubt(POSITIONAL_REASON);
      return written;
    }
    return { ...Object.fromEntries(Object.entries(written).filter(([name]) => name !== "value")), [first.name]: positional };
  }

  /** The annotations written on `type`, in the order they are written; the ones that stand for a type outside the request are left out. */
  metasOf(type: TypeInfo): readonly MetaUse[] {
    const known = this.metas.get(type.key);
    if (known !== undefined) return known;
    const found: MetaUse[] = [];
    const entry = type.entry;
    if (entry === undefined) {
      const meta = frameworkMeta(type.simple);
      if (meta !== undefined) found.push({ type: this.framework(meta.target), written: meta.written });
    } else {
      for (const annotation of entry.symbol.annotations ?? []) {
        if (annotation.name.startsWith("\u0000")) {
          this.doubt(ALIAS_REASON);
          continue;
        }
        const target = this.resolve(entry, annotation.name);
        if (target !== undefined) found.push({ type: target, written: this.normalise(target, annotation.arguments) });
      }
    }
    this.metas.set(type.key, found);
    return found;
  }

  /**
   * The attribute that the `@AliasFor` of `attr` names, or `undefined` when it has none or Spring would not accept it (a doubt). An alias that names no annotation is a mirror of another
   * attribute of the same type; an alias that names an annotation outside the request is a doubt, because that annotation may be one the mapping is read through.
   */
  aliasTarget(type: TypeInfo, attr: Attr): Attr | undefined {
    const alias = attr.alias;
    if (alias === undefined) return undefined;
    if (alias.annotation === "?" || alias.attribute === "?") {
      this.doubt(ALIAS_REASON);
      return undefined;
    }
    let target: TypeInfo | undefined = type;
    if (alias.annotation !== undefined) {
      const owner = type.entry;
      target = owner === undefined ? this.framework(alias.annotation) : this.resolve(owner, alias.annotation);
    }
    if (target === undefined) {
      this.doubt(OUTSIDE_REASON);
      return undefined;
    }
    const found = target.attrs.find((candidate) => candidate.name === (alias.attribute ?? attr.name));
    if (found === undefined || found === attr) {
      this.doubt(MIRROR_REASON);
      return undefined;
    }
    // A mirror inside one type must name each other (`AnnotationTypeMapping.resolveAliasTarget`).
    if (target === type && found.alias !== undefined && (found.alias.annotation !== undefined || (found.alias.attribute ?? found.name) !== attr.name)) this.doubt(MIRROR_REASON);
    return found;
  }

  /** The attributes of `type` that alias each attribute (`AnnotationTypeMapping.aliasedBy`), by the key of the attribute they alias. */
  aliasedBy(type: TypeInfo): ReadonlyMap<string, readonly Attr[]> {
    const known = this.targets.get(type.key);
    if (known !== undefined) return known;
    const found = new Map<string, Attr[]>();
    for (const attr of type.attrs) {
      const target = this.aliasTarget(type, attr);
      if (target === undefined) continue;
      const list = found.get(target.key);
      if (list === undefined) found.set(target.key, [attr]);
      else list.push(attr);
    }
    this.targets.set(type.key, found);
    return found;
  }
}
