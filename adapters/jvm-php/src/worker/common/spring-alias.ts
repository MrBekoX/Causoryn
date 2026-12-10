/**
 * The attributes of a request mapping that a composed Spring annotation sets, worked out the way spring-core does it (7.1.0 and 6.2.19, `org.springframework.core.annotation`):
 * `AnnotationTypeMappings` builds one mapping per annotation type that the root annotation carries, breadth first; the constructor of each (`AnnotationTypeMapping.processAliases`)
 * collects, for each attribute, the attributes of the annotations above it that alias it, puts those that belong to one annotation into one mirror set (on every mapping up to the root,
 * so elements of the root that reach one attribute through different levels are one set), points the attribute at the first attribute of the root that reaches it (`aliasMappings`) and
 * remembers the nearest meta-annotation that sets it (`annotationValueMappings`); `TypeMappedAnnotation.getValue` then reads a value through those tables and
 * `MirrorSets.MirrorSet.resolve` picks the value that was written and differs from the default. This module is that algorithm over the annotation data the readers keep.
 *
 * What it cannot place, it does not guess: every case where the value may differ from Spring's is a doubt, which makes the route `heuristic` (see `TypeTable.doubt`): values that are not
 * literals where they are compared, written values of one mirror set that differ (Spring fails at startup), a default that was not read, an alias Spring rejects, an annotation outside the
 * request in the alias graph, more than one mapping annotation, and every element that Spring 6.2 would override by its name alone (convention, removed in 7.0).
 */
import type { AnnotationItem } from "../types.js";
import { MIRROR_REASON, MULTIPLE_REASON, CONVENTION_REASON, ALIAS_REASON, type Attr, type Items, type MetaUse, type TypeInfo, type TypeTable, type Written } from "./spring-types.js";

/** Most mappings (annotation types met along the annotations of one composed annotation) that are built. */
const MAX_NODES = 96;
/** Deepest meta-annotation level that is followed. */
const MAX_DISTANCE = 7;

interface MirrorSet {
  indexes: number[];
}

/** One `AnnotationTypeMapping`. */
export interface Node {
  readonly type: TypeInfo;
  readonly source: Node | undefined;
  root: Node;
  readonly distance: number;
  /** The annotation as written on its source (the root: not known until a use is read, see `evaluate`). */
  readonly written: Written | undefined;
  readonly metaTypes: ReadonlySet<string>;
  readonly aliasMappings: number[];
  readonly valueMappings: number[];
  readonly valueSources: (Node | undefined)[];
  readonly closures: (ReadonlySet<string> | undefined)[];
  readonly assigned: (MirrorSet | undefined)[];
  sets: MirrorSet[];
  readonly claimed: Set<string>;
}

/** The mapping of a request mapping annotation that a composed annotation reaches, and what is known about it without the arguments of the use. */
export interface Template {
  readonly root: TypeInfo;
  readonly nodes: readonly Node[];
  readonly request: Node | undefined;
  readonly exchange: Node | undefined;
  readonly doubt: string | undefined;
  readonly evidence: TypeTable["evidence"];
  /** The reason that the conventions of Spring 6.2 may change the value, per terminal. */
  readonly convention: ReadonlyMap<Node, boolean>;
}

/** What the use of an annotation sets: the items of an attribute, or `undefined` when they are not known. */
interface Value {
  readonly items: Items | undefined;
  /** True when this is the default of the very attribute it is the value of (a value that was not written). */
  readonly own: boolean;
}

/** True when both lists are read completely and equal; `undefined` when a value is not a literal or not known (the answer is then a doubt). */
function equalItems(first: Items | undefined, second: Items | undefined): boolean | undefined {
  if (first === undefined || second === undefined) return undefined;
  if (first.length !== second.length) return false;
  let known = true;
  for (let at = 0; at < first.length; at += 1) {
    const one = first[at] as AnnotationItem;
    const other = second[at] as AnnotationItem;
    if (one.kind === "dynamic" || other.kind === "dynamic") known = false;
    else if (one.kind !== other.kind || one.value !== other.value) return false;
  }
  return known ? true : undefined;
}

class Builder {
  readonly nodes: Node[] = [];

  constructor(private readonly table: TypeTable) {}

  /** `AnnotationTypeMappings`: the mappings of the root annotation type and of the annotations it carries, breadth first; each is processed as it is made. */
  build(type: TypeInfo): void {
    const queue: Node[] = [];
    const first = this.make(undefined, type, undefined);
    queue.push(first);
    while (queue.length > 0) {
      const node = queue.shift() as Node;
      this.nodes.push(node);
      if (node.distance >= MAX_DISTANCE || this.nodes.length + queue.length >= MAX_NODES) {
        if (this.table.metasOf(node.type).length > 0) this.table.doubt(ALIAS_REASON);
        continue;
      }
      for (const meta of this.table.metasOf(node.type)) {
        if (node.metaTypes.has(meta.type.key)) continue;
        queue.push(this.make(node, meta.type, meta));
      }
    }
    this.validate();
  }

  private make(source: Node | undefined, type: TypeInfo, meta: MetaUse | undefined): Node {
    const size = type.attrs.length;
    const node: Node = {
      type,
      source,
      root: source?.root as Node,
      distance: source === undefined ? 0 : source.distance + 1,
      written: meta?.written,
      metaTypes: new Set([...(source?.metaTypes ?? []), type.key]),
      aliasMappings: new Array<number>(size).fill(-1),
      valueMappings: new Array<number>(size).fill(-1),
      valueSources: new Array<Node | undefined>(size).fill(undefined),
      closures: new Array<ReadonlySet<string> | undefined>(size).fill(undefined),
      assigned: new Array<MirrorSet | undefined>(size).fill(undefined),
      sets: [],
      claimed: new Set(),
    };
    if (source === undefined) node.root = node;
    this.processAliases(node);
    return node;
  }

  private processAliases(node: Node): void {
    for (let at = 0; at < node.type.attrs.length; at += 1) {
      const attr = node.type.attrs[at] as Attr;
      const aliases = this.collect(node, attr);
      node.closures[at] = new Set(aliases.map((alias) => alias.key));
      if (aliases.length > 1) this.process(node, at, new Set(aliases.map((alias) => alias.key)));
    }
  }

  /** `collectAliases`: the attribute and, going up from this mapping to the root, the attributes of each mapping that alias what was collected before that mapping. */
  private collect(node: Node, attr: Attr): Attr[] {
    const aliases: Attr[] = [attr];
    for (let mapping: Node | undefined = node; mapping !== undefined; mapping = mapping.source) {
      const size = aliases.length;
      const by = this.table.aliasedBy(mapping.type);
      for (let at = 0; at < size; at += 1) {
        const additional = by.get((aliases[at] as Attr).key);
        if (additional !== undefined) aliases.push(...additional);
      }
    }
    return aliases;
  }

  private process(node: Node, attributeIndex: number, aliases: ReadonlySet<string>): void {
    const rootIndex = node.root.type.attrs.findIndex((attr) => aliases.has(attr.key));
    for (let mapping: Node | undefined = node; mapping !== undefined; mapping = mapping.source) {
      if (rootIndex !== -1 && mapping !== node.root) {
        mapping.type.attrs.forEach((attr, at) => {
          if (aliases.has(attr.key)) mapping!.aliasMappings[at] = rootIndex;
        });
      }
      this.updateFrom(mapping, aliases);
      for (const key of aliases) mapping.claimed.add(key);
      if (mapping.distance > 0) {
        const written = mapping.written;
        const resolved = resolveSets(this.table, mapping, (at) => ownValue(mapping as Node, written, at));
        mapping.type.attrs.forEach((attr, at) => {
          if (aliases.has(attr.key)) {
            node.valueMappings[attributeIndex] = resolved[at] as number;
            node.valueSources[attributeIndex] = mapping;
          }
        });
      }
    }
  }

  /** `MirrorSets.updateFrom`: the attributes of the mapping that are among `aliases` become one set when there are two or more. */
  private updateFrom(node: Node, aliases: ReadonlySet<string>): void {
    let set: MirrorSet | undefined;
    let size = 0;
    let last = -1;
    node.type.attrs.forEach((attr, at) => {
      if (!aliases.has(attr.key)) return;
      size += 1;
      if (size > 1) {
        if (set === undefined) {
          set = { indexes: [] };
          node.assigned[last] = set;
        }
        node.assigned[at] = set;
      }
      last = at;
    });
    if (set === undefined) return;
    const made = set;
    made.indexes = node.assigned.flatMap((entry, at) => (entry === made ? [at] : []));
    node.sets = [...new Set(node.assigned.filter((entry): entry is MirrorSet => entry !== undefined))];
  }

  /** `afterAllMappingsSet`: the checks after which Spring refuses to start; a mapping that fails one is never certain. */
  private validate(): void {
    for (const node of this.nodes) {
      for (const attr of node.type.attrs) {
        if (attr.alias !== undefined && !node.claimed.has(attr.key) && this.table.aliasTarget(node.type, attr) !== undefined) this.table.doubt(MIRROR_REASON);
      }
      for (const set of node.sets) {
        const first = node.type.attrs[set.indexes[0] as number] as Attr;
        for (const at of set.indexes.slice(1)) {
          const other = node.type.attrs[at] as Attr;
          if (first.def === undefined || other.def === undefined || equalItems(first.def, other.def) !== true) this.table.doubt(MIRROR_REASON);
        }
      }
    }
  }
}

/** The value of attribute `at` of the annotation written as `written` on `node` (or of the root annotation): the written value, or the default. */
function ownValue(node: Node, written: Written | undefined, at: number): Value {
  const attr = node.type.attrs[at] as Attr;
  const given = written?.[attr.name];
  return given === undefined ? { items: attr.def, own: true } : { items: given, own: false };
}

/** `isEquivalentToDefaultValue`, with a doubt when the answer is not known. */
function isDefault(table: TypeTable, attr: Attr, value: Value): boolean {
  if (value.own) return true;
  const same = equalItems(attr.def, value.items);
  if (same === undefined) table.doubt(MIRROR_REASON);
  return same === true;
}

/** `MirrorSets.resolve`: for each attribute of the mapping, the index of the attribute of its mirror set whose value counts. */
function resolveSets(table: TypeTable, node: Node, get: (at: number) => Value): number[] {
  const result = node.type.attrs.map((_, at) => at);
  for (const set of node.sets) {
    let resolved = -1;
    let last: Value | undefined;
    for (const at of set.indexes) {
      const value = get(at);
      const attr = node.type.attrs[at] as Attr;
      if (isDefault(table, attr, value)) {
        if (resolved === -1) resolved = at;
        continue;
      }
      if (last !== undefined) {
        const same = equalItems(last.items, value.items);
        if (same === true) {
          if (resolved === -1) resolved = at;
          continue;
        }
        // Two values that differ in one mirror set: Spring throws, so no route exists; a value that is not known may be the same.
        table.doubt(MIRROR_REASON);
      }
      resolved = at;
      last = value;
    }
    for (const at of set.indexes) result[at] = resolved;
  }
  return result;
}

/** `TypeMappedAnnotation` of the mapping `target` of a root annotation written with `rootWritten`. */
class Reader {
  private readonly rootSets: number[];
  private readonly ownSets: number[];

  constructor(
    table: TypeTable,
    private readonly target: Node,
    private readonly rootWritten: Written,
  ) {
    const root = target.root;
    this.rootSets = resolveSets(table, root, (at) => ownValue(root, rootWritten, at));
    this.ownSets = target === root ? this.rootSets : resolveSets(table, target, (at) => this.value(at, true));
  }

  /** `getValue(attributeIndex, forMirrorResolution)`. */
  private value(at: number, forMirror: boolean): Value {
    const target = this.target;
    let mapping = target;
    let index = at;
    const mapped = target.aliasMappings[at] as number;
    if (mapped !== -1) {
      mapping = target.root;
      index = mapped;
    }
    if (!forMirror) index = (mapping.distance !== 0 ? this.ownSets : this.rootSets)[index] as number;
    if (mapping.distance === 0) return ownValue(mapping, this.rootWritten, index);
    const sourceIndex = target.valueMappings[index] as number;
    const source = target.valueSources[index];
    if (sourceIndex !== -1 && source !== undefined && !(source === target && forMirror)) return ownValue(source, source.written, sourceIndex);
    return ownValue(target, target.written, index);
  }

  /** The items that the attribute `name` of the mapping has; `undefined` when they are not known. */
  read(name: string): Items | undefined {
    const at = this.target.type.attrs.findIndex((attr) => attr.name === name);
    if (at === -1) return undefined;
    return this.value(at, false).items;
  }
}

/** True when Spring 6.2 may take a value of the mapping `target` from an element of an annotation above it by the name alone (`addConventionMappings`, `addConventionAnnotationValues`). */
function conventionApplies(table: TypeTable, target: Node): boolean {
  const chain: Node[] = [];
  for (let node: Node | undefined = target.source; node !== undefined; node = node.source) chain.unshift(node);
  return target.type.attrs.some((attr, at) => {
    if (attr.name === "value") return false;
    const closure = target.closures[at] as ReadonlySet<string>;
    return chain.some((above) => {
      const same = above.type.attrs.find((candidate) => candidate.name === attr.name);
      if (same === undefined) return false;
      // The root is exempt when the element names an annotation (`isExplicitAttributeOverride`); an element of a meta-annotation is not exempt unless it is in the alias set of the attribute.
      if (above.distance !== 0) return !closure.has(same.key);
      const named = table.aliasTarget(above.type, same);
      return named === undefined || named.key.startsWith(`${above.type.key}#`);
    });
  });
}

/** The mappings of the annotations that `type` carries, and what they say before the arguments of a use are known. */
export function buildTemplate(table: TypeTable, type: TypeInfo): Template {
  const builder = new Builder(table);
  builder.build(type);
  const requests = builder.nodes.filter((node) => node.type.role === "request");
  const exchanges = builder.nodes.filter((node) => node.type.role === "exchange");
  if (requests.length > 1 || exchanges.length > 1) table.doubt(MULTIPLE_REASON);
  const convention = new Map<Node, boolean>();
  for (const node of [...requests.slice(0, 1), ...exchanges.slice(0, 1)]) convention.set(node, conventionApplies(table, node));
  return { root: type, nodes: builder.nodes, request: requests[0], exchange: exchanges[0], doubt: table.doubtful, evidence: table.evidence, convention };
}

/** What a use of the root annotation sets in the mapping `target`: the items of the attributes `names`, and the doubt that goes with them. */
export function evaluate(table: TypeTable, template: Template, target: Node, written: Written, names: readonly string[]): { readonly args: Record<string, Items>; readonly doubt: string | undefined } {
  const before = table.doubtful;
  table.doubtful = template.doubt;
  const rootWritten = table.normalise(template.root, written);
  const reader = new Reader(table, target, rootWritten);
  const args: Record<string, Items> = {};
  for (const name of names) {
    const items = reader.read(name);
    args[name] = items ?? [{ kind: "dynamic" }];
    if (items === undefined) table.doubt(MIRROR_REASON);
  }
  if (template.convention.get(target) === true) table.doubt(CONVENTION_REASON);
  const doubt = table.doubtful;
  table.doubtful = before;
  return { args, doubt };
}
