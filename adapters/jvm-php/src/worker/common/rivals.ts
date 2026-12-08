/**
 * Applicability by type, as ONE question asked after a call was selected (Kotlin specification, Overload resolution, Call without
 * an explicit receiver). Kotlin walks a fixed list of levels (the members of each implicit receiver, then the extensions that apply
 * to it, then the explicit imports, the package, the star imports and the default imports; the constructors of the classifiers are
 * callables of the level that declares the classifier), and the first level that holds an APPLICABLE callable binds: a level whose
 * candidates take the argument count but not the argument types is skipped. The worker reads argument counts, not argument types,
 * so a selection is proven only when no other declaration the call could select exists in the walk. This module lists, level by
 * level, every declaration of the name that takes the argument count and every doubt a level cannot settle (an open supertype graph,
 * an import or a default import the request does not hold, a request that misses files); `Rivals.verdict` compares them with the
 * selection. A call with no argument keeps its level: every candidate of a farther level is overridden by an applicable nearer
 * one (a nearer declaration of no parameter accepts it), so only a declaration of a NEARER level, which the call path does not
 * list (the constructor of a classifier), can take it.
 */
import type { CallSite, SymbolDecl } from "../types.js";
import { ClassifierRivals } from "./classifier-rivals.js";
import { isDefaultImportFunction } from "./default-imports.js";
import type { Hierarchy, MemberLookup } from "./hierarchy.js";
import { sameSignature } from "./overloads.js";
import { isPlatformType } from "./platform-types.js";
import type { Receiver, ReceiverScope } from "./receivers.js";
import type { Shadows } from "./shadows.js";
import { entryKey, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";
import { unseenFunctionImport, unseenStarImport } from "./unseen-imports.js";

/** What a level cannot settle. */
export type RivalDoubt = "extension" | "open" | "unseen" | "property" | "implicitDeclaration";

/** The declarations and doubts of one level. */
interface Level {
  readonly entries: SymbolEntry[];
  readonly doubts: RivalDoubt[];
}

/** What the walk found besides the selection. */
export interface Verdict {
  /** Declarations of other levels (or of the level of the selection) that take the argument count and have another signature. */
  readonly rivals: Selection;
  /** The first doubt of a level at or beyond the selection, in the order extension, open, unseen. */
  readonly doubt: RivalDoubt | undefined;
  /** True when the request misses files, so a declaration of any level may be in one of them. */
  readonly incomplete: boolean;
  /**
   * Set when every rival is one only because the selection may not be visible to the compilation of the caller (a module or a source set the
   * layout does not tell, `MemberAccess.unprovenInternal`, `unprovenSourceSet`): an invisible declaration is not an inapplicable one, so the
   * call may bind the next level whatever its arguments are.
   */
  readonly visibility?: "internal" | "sourceSet";
}

/** What the walk needs of the resolver. */
export interface RivalHooks {
  /** The functions of a qualified name that a call with the argument count can reach. */
  readonly functions: (qualifiedName: string, arity: number, caller: SymbolEntry) => Selection;
  /** What a receiver has under the name of the call. */
  readonly lookupOn: (receiver: Receiver, name: string, arity: number, caller: SymbolEntry) => MemberLookup;
}

const ORDER: readonly RivalDoubt[] = ["extension", "open", "unseen", "property", "implicitDeclaration"];

/** Bound of the memo of top-level properties; it is cleared when it is full. */
const MAX_PROPERTY_MEMO = 100_000;

const NO_VERDICT: Verdict = { rivals: selectFirst([]), doubt: undefined, incomplete: false };

/** What the call writes besides positional arguments, which tells two declarations of one parameter list apart. */
interface CallShape {
  /** The names of the named arguments: a call that names one is applicable only to a declaration with a parameter of that name. */
  readonly named?: readonly string[];
  /** The explicit type arguments: a call that has some is applicable only to a function with as many type parameters. */
  readonly typeArguments?: number;
}

/**
 * True when two declarations with one parameter list stand or fall together for the call: when it names an argument their parameter names
 * must agree, and when it has type arguments they must declare as many type parameters (a name or a count the outline did not read makes
 * them different). Spec: Overload resolution, filters by named parameters and by specified type arguments.
 */
function sameForCall(left: SymbolDecl, right: SymbolDecl, shape: CallShape): boolean {
  if (shape.named !== undefined) {
    const first = left.parameterNames;
    const second = right.parameterNames;
    if (first === undefined || second === undefined || first.length !== second.length || !first.every((name, at) => name === second[at])) return false;
  }
  return shape.typeArguments === undefined || (left.typeParameters !== undefined && left.typeParameters === right.typeParameters);
}

export class Rivals {
  /** Whether a top-level property, constant or alias of a package has a name, by package and name (see `topLevelProperty`). */
  private readonly topLevelProperties = new Map<string, boolean>();

  /** Whether a property or an extension property has a name anywhere in the request, by name (see `propertyNamed`). */
  private readonly propertiesOfName = new Map<string, boolean>();

  /** The classifiers whose constructors compete with a function or a static member of the called name. */
  readonly classifiers: ClassifierRivals;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly shadows: Shadows,
    private readonly receivers: ReceiverScope,
    private readonly hooks: RivalHooks,
  ) {
    this.classifiers = new ClassifierRivals(index, hierarchy, hooks.functions);
  }

  /** The constructors a call with `arity` arguments can reach in the classifier `type`; a class with none declared has the implicit one of no parameter. */
  private constructorsOf(type: SymbolEntry, arity: number, caller: SymbolEntry): SymbolEntry[] {
    if (type.symbol.kind !== "Class") return [];
    const lookup = this.hierarchy.findConstructors(type, arity, caller);
    if (lookup.matching.count > 0) return [...lookup.matching.first];
    return !lookup.declared && (arity === 0 || arity < 0) ? [type] : [];
  }

  /** The classifiers a name written in `caller` can be, with their constructors. */
  private classifier(level: Level, qualifiedName: string, arity: number, caller: SymbolEntry): void {
    for (const type of this.index.visibleTypes(qualifiedName, caller)) level.entries.push(...this.constructorsOf(type, arity, caller));
  }

  /**
   * True when a file of the package `namespace` declares a top-level property (or constant, or alias) named `name`: a call `name(...)`
   * may reach it through `invoke`, and a property is a callable of the level of its package, as the functions are (Kotlin specification,
   * Overload resolution, Callables and invoke convention). Properties have no node, so the worker cannot tell whether one can be called.
   */
  private topLevelProperty(namespace: string, name: string): boolean {
    const key = `${namespace}\u0000${name}`;
    let known = this.topLevelProperties.get(key);
    if (known === undefined) {
      known = this.index.filesDeclaringTopLevel(namespace, name).some((file) => file.topLevelProperties?.includes(name) === true);
      if (this.topLevelProperties.size >= MAX_PROPERTY_MEMO) this.topLevelProperties.clear();
      this.topLevelProperties.set(key, known);
    }
    return known;
  }

  /**
   * True when a property named `name` may be called on a receiver as `receiver.name(args)` besides the members of the receiver: a property whose type is an
   * extension function type is an extension callable of the scope that declares it (Kotlin specification, Overload resolution, Call with an explicit
   * receiver): of the package, of an explicit or a star import, of an object imported by name, a member or an extension property of an implicit receiver of the
   * caller, or a member of the receiver of a lambda (local values are the call site's `localExtension`). Properties have no type in the outline, so any property
   * of the name counts.
   */
  private propertyCallable(caller: SymbolEntry, name: string, at: number | undefined, memberScope: CallSite["memberScope"]): boolean {
    if (this.topLevelValue(caller, name, at)) return true;
    // The receiver of a lambda is not read: any property or extension property of the name may be one of its members (`with(h) { Log.d(e) }`). Nor is the receiver of an
    // extension function on a type that is not declared in the request, which is an implicit receiver too.
    const { list, opaque, gap } = this.receivers.of(caller);
    if (opaque || ([memberScope, gap].includes("lambda") && this.propertyNamed(name))) return true;
    return list.length > 0 && (this.shadows.propertyBinds(caller, name, list, list.length - 1) || this.shadows.extensionValueBinds(caller, name, list));
  }

  /**
   * True when the request declares a property or an extension property named `name`: the member a lambda receiver that is not read may have. The scan of the extensions of the name is
   * made once for the name and paid from the work budget; a scan the budget cannot pay answers true, the doubt.
   */
  private propertyNamed(name: string): boolean {
    const known = this.propertiesOfName.get(name);
    if (known !== undefined) return known;
    const extensions = this.index.extensionsNamed(name);
    const found = this.index.propertiesNamed(name).length > 0 || !this.index.budget.charge(extensions.length) || extensions.some((extension) => extension.symbol.extensionProperty === true);
    if (this.propertiesOfName.size >= MAX_PROPERTY_MEMO) this.propertiesOfName.clear();
    this.propertiesOfName.set(name, found);
    return found;
  }

  /**
   * True when a property named `name` may be a value in scope of the code of `caller`, apart from the members of its implicit receivers: a top-level property of the package, of an
   * explicit import (a top-level one, or one of an object imported by name) or of a star import. A value binds before a classifier of the same name at its level (Kotlin
   * specification, Overload resolution: Callables and invoke convention; Scopes and identifiers), so a name written before a dot is that value, not the classifier, when this is true.
   * The worker does not tell the package and the star imports apart, and caps in both. An explicit import of the name binds before the package and the star imports, so with
   * `explicitFirst` (the name is a classifier) only the values that an explicit import brings in count when the file imports the name explicitly.
   */
  topLevelValue(caller: SymbolEntry, name: string, at: number | undefined, explicitFirst = false): boolean {
    const scope = this.index.scopeOf(caller.file.path, caller.symbol.block, at);
    const imported = scope.callables.get(this.index.foldName(name)) ?? [];
    const closed = explicitFirst && (scope.explicit.get(this.index.foldName(name))?.length ?? 0) > 0;
    if (!closed && this.topLevelProperty(this.index.namespaceOf(caller), name)) return true;
    // The imports of the name are asked one by one: the scan pays one step for each, and a spent budget answers that a value may exist.
    if (!this.index.budget.charge(imported.length)) return true;
    for (const decl of imported) {
      const cut = decl.target.lastIndexOf(this.index.settings.separator);
      const holder = cut < 0 ? "" : decl.target.slice(0, cut);
      if (this.topLevelProperty(holder, decl.target.slice(cut + 1))) return true;
      if (this.index.lookupTypes(holder).some((type) => this.index.propertiesOf(name, type).length > 0)) return true;
    }
    // Each import on demand is asked: the scan pays one step for each, and a spent budget answers that a value may exist (the caller then caps the call).
    if (!closed && !this.index.budget.charge(scope.wildcards.length)) return true;
    return !closed && scope.wildcards.some((decl) => this.topLevelProperty(decl.target, name) || this.index.lookupTypes(decl.target).some((type) => this.index.propertiesOf(name, type).length > 0));
  }

  private levels(caller: SymbolEntry, name: string, arity: number, at: number | undefined): Level[] {
    const levels: Level[] = [];
    const list = this.receivers.of(caller).list;
    for (const receiver of list) {
      const lookup = this.hooks.lookupOn(receiver, name, arity, caller);
      const level: Level = { entries: [...lookup.found.first, ...lookup.visible.first], doubts: [] };
      if (this.hierarchy.hasOpenChain(receiver.type)) level.doubts.push("open");
      // A member the language gives the receiver without a declaration (an enum's `values` and `valueOf`) is a candidate that is no graph node.
      if (lookup.implicit === true) level.doubts.push("implicitDeclaration");
      // The members of Object and Any are members of the receiver itself (an override replaces them), so only an extension is a doubt of the level.
      const binding = this.shadows.nearerBinding(caller, name, arity, [receiver.type]);
      if (binding?.kind === "extension") {
        level.entries.push(...binding.candidates.first);
        level.doubts.push("extension");
      }
      levels.push(level);
    }
    const scope = this.index.scopeOf(caller.file.path, caller.symbol.block, at);
    const explicit: Level = { entries: [], doubts: [] };
    for (const decl of scope.callables.get(this.index.foldName(name)) ?? []) {
      explicit.entries.push(...this.hooks.functions(decl.target, arity, caller).first);
      this.classifier(explicit, decl.target, arity, caller);
      if (unseenFunctionImport(this.index, decl) && this.index.lookupTypes(decl.target).length === 0) explicit.doubts.push("unseen");
      const cut = decl.target.lastIndexOf(this.index.settings.separator);
      if (this.topLevelProperty(cut < 0 ? "" : decl.target.slice(0, cut), decl.target.slice(cut + 1))) explicit.doubts.push("property");
    }
    // An import that could not be read may bring a callable of the name that binds before the package does.
    if (scope.unreadable) explicit.doubts.push("unseen");
    levels.push(explicit);
    const namespace = this.index.namespaceOf(caller);
    const own: Level = { entries: [...this.hooks.functions(this.index.join(namespace, name), arity, caller).first], doubts: [] };
    this.classifier(own, this.index.join(namespace, name), arity, caller);
    if (this.index.declaresTypeAlias(namespace, name)) own.doubts.push("unseen");
    if (this.topLevelProperty(namespace, name)) own.doubts.push("property");
    // A classifier of the name that a scope between the caller and the package declares (a nested or an inner class) is bound by the type name lookup.
    const nested = this.index.resolveTypeName(caller, name, at);
    if (nested.kind === "inset" && nested.byWildcard !== true) own.entries.push(...this.constructorsOf(nested.entry, arity, caller));
    levels.push(own);
    const stars: Level = { entries: [], doubts: [] };
    if (!this.index.budget.charge(scope.wildcards.length)) stars.doubts.push("unseen");
    for (const decl of this.index.budget.spent ? [] : scope.wildcards) {
      const qualified = this.index.join(decl.target, name);
      stars.entries.push(...this.hooks.functions(qualified, arity, caller).first);
      this.classifier(stars, qualified, arity, caller);
      if (this.index.declaresTypeAlias(decl.target, name) || unseenStarImport(this.index, decl)) stars.doubts.push("unseen");
      if (this.topLevelProperty(decl.target, name)) stars.doubts.push("property");
    }
    levels.push(stars);
    const defaults: Level = { entries: [], doubts: [] };
    if (isDefaultImportFunction(name, arity) || isPlatformType("kotlin", name)) defaults.doubts.push("unseen");
    levels.push(defaults);
    return levels;
  }

  /** Everything a call written in `caller` could select besides `selected`, or no doubt at all when the walk holds nothing else. */
  verdict(caller: SymbolEntry, name: string, arity: number, at: number | undefined, selected: readonly SymbolEntry[], shape: CallShape = {}): Verdict {
    if (selected.some((entry) => entry.symbol.local === true)) return NO_VERDICT;
    const levels = this.levels(caller, name, arity, at);
    const keys = new Set(selected.map(entryKey));
    const hit = levels.findIndex((level) => level.entries.some((entry) => keys.has(entryKey(entry))));
    const unproven = this.unprovenVisibility(caller, selected);
    const rivals = new Map<string, SymbolEntry>();
    const invisible = new Map<string, SymbolEntry>();
    const doubts = new Set<RivalDoubt>();
    levels.forEach((level, position) => {
      const nearer = hit >= 0 && position < hit;
      // A call with no argument keeps its level against every farther one (see the header), unless the selection may be invisible to the caller.
      if (arity === 0 && !nearer && unproven === undefined) return;
      for (const entry of level.entries) {
        if (keys.has(entryKey(entry)) || rivals.has(entryKey(entry))) continue;
        // When the nearer declaration is not applicable, one of the same signature is not either; when it is not visible, it may well be.
        if (!nearer && (arity === 0 || this.sameAs(selected, entry, shape))) invisible.set(entryKey(entry), entry);
        else rivals.set(entryKey(entry), entry);
      }
      for (const doubt of level.doubts) doubts.add(doubt);
    });
    const hidden = unproven !== undefined && rivals.size === 0 && invisible.size > 0;
    if (unproven !== undefined) for (const [key, entry] of invisible) rivals.set(key, entry);
    return {
      rivals: selectFirst(rivals.values()),
      doubt: ORDER.find((doubt) => doubts.has(doubt)),
      incomplete: arity !== 0 && this.index.settings.incomplete === true,
      ...(hidden ? { visibility: unproven } : {}),
    };
  }

  /** The reason the compilation of the caller may not see the selection, when the layout of the paths does not tell. */
  private unprovenVisibility(caller: SymbolEntry, selected: readonly SymbolEntry[]): "internal" | "sourceSet" | undefined {
    const access = this.hierarchy.access;
    return access.unprovenInternal(selected, caller) ? "internal" : access.unprovenSourceSet(selected, caller) ? "sourceSet" : undefined;
  }

  /**
   * The walk of a call with an explicit receiver (`this.f(x)`, `super.f(x)`, `Obj.f(x)`, `Companion.f(x)`, `Type.f(x)`): the members of the
   * receiver type come first, and the extensions of the receiver (of the request, of an import outside it, of the default imports) bind when
   * no member takes the argument types (Kotlin specification, Overload resolution, Call with an explicit receiver). A call with no argument
   * keeps its member: a member of no parameter is applicable to it. It is capped when a property of an extension function type may be in scope: Kotlin 2.x binds
   * its `invoke` before that member, Kotlin 1.9 binds the member.
   */
  explicit(caller: SymbolEntry, site: Pick<CallSite, "name" | "arity" | "at" | "receiver" | "named" | "typeArguments" | "memberScope">, selected: readonly SymbolEntry[]): Verdict {
    if (site.arity === 0) return this.propertyCallable(caller, site.name, site.at, site.memberScope) ? { rivals: selectFirst([]), doubt: "property", incomplete: this.index.settings.incomplete === true } : NO_VERDICT;
    const types = this.explicitTypes(caller, site, selected);
    const supply = this.shadows.extensionSupply(caller, site.name, site.arity, types);
    const shape: CallShape = { ...(site.named === undefined ? {} : { named: site.named }), ...(site.typeArguments === undefined ? {} : { typeArguments: site.typeArguments }) };
    // A property of the receiver type (its own, an inherited one, one of its companion) that has the name is a callable of the member level: it is called through `invoke`.
    // A property of an extension function type (`val d: Log.(Throwable) -> Unit`) is a candidate after the members, wherever it is declared (see `propertyCallable`).
    const property = this.shadows.propertyBinds(caller, site.name, types.map((type) => ({ type })), types.length - 1) || this.propertyCallable(caller, site.name, site.at, site.memberScope);
    return {
      rivals: selectFirst(supply.candidates.filter((extension) => !this.sameAs(selected, extension, shape))),
      doubt: supply.unseen ? "extension" : property ? "property" : undefined,
      incomplete: this.index.settings.incomplete === true,
    };
  }

  /** The types the receiver of a call may have: the type written, its companion, the type of `this`, and the types that declare the selection. */
  private explicitTypes(caller: SymbolEntry, site: Pick<CallSite, "at" | "receiver">, selected: readonly SymbolEntry[]): SymbolEntry[] {
    const types = new Map<string, SymbolEntry>();
    const add = (entry: SymbolEntry | undefined): void => {
      if (entry !== undefined) types.set(entryKey(entry), entry);
    };
    const owner = this.index.enclosingTypes(caller)[0];
    if (site.receiver.kind === "self") add(owner);
    // `super` is the value of a supertype of the enclosing type: an extension of the class itself does not apply to it.
    if (site.receiver.kind === "super" && owner !== undefined) for (const supertype of this.hierarchy.levels(owner, false)[0] ?? []) add(supertype);
    if (site.receiver.kind === "type") {
      const resolved = this.index.resolveTypeName(caller, site.receiver.typeName, site.at);
      if (resolved.kind === "inset") {
        add(resolved.entry);
        add(this.index.companionOf(resolved.entry));
      }
    }
    for (const entry of selected) {
      for (const owner of entry.symbol.parent === undefined ? [] : this.index.lookupTypes(entry.symbol.parent)) add(owner);
    }
    return [...types.values()];
  }

  /**
   * True when `entry` has the signature of one of the selected declarations: when the nearer one is not applicable, neither is this one. A call
   * that names an argument is applicable only to a declaration with a parameter of that name, so two declarations whose parameters have other
   * names are not one signature for it (Kotlin specification, Overload resolution, Determining function applicability for a specific call).
   */
  private sameAs(selected: readonly SymbolEntry[], entry: SymbolEntry, shape: CallShape): boolean {
    const decl: SymbolDecl = entry.symbol;
    return decl.parameters !== undefined && selected.some((one) => sameSignature(this.index, one, entry) && sameForCall(one.symbol, decl, shape));
  }
}
