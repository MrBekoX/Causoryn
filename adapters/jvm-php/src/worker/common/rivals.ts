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
import type { SymbolDecl } from "../types.js";
import { isDefaultImportFunction } from "./default-imports.js";
import type { Hierarchy, MemberLookup } from "./hierarchy.js";
import { sameSignature } from "./overloads.js";
import { isPlatformType } from "./platform-types.js";
import type { Receiver, ReceiverScope } from "./receivers.js";
import type { Shadows } from "./shadows.js";
import { entryKey, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";
import { unseenFunctionImport, unseenStarImport } from "./unseen-imports.js";

/** What a level cannot settle. */
export type RivalDoubt = "extension" | "open" | "unseen";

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
}

/** What the walk needs of the resolver. */
export interface RivalHooks {
  /** The functions of a qualified name that a call with the argument count can reach. */
  readonly functions: (qualifiedName: string, arity: number, caller: SymbolEntry) => Selection;
  /** What a receiver has under the name of the call. */
  readonly lookupOn: (receiver: Receiver, name: string, arity: number, caller: SymbolEntry) => MemberLookup;
}

const ORDER: readonly RivalDoubt[] = ["extension", "open", "unseen"];

const NO_VERDICT: Verdict = { rivals: selectFirst([]), doubt: undefined, incomplete: false };

export class Rivals {
  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly shadows: Shadows,
    private readonly receivers: ReceiverScope,
    private readonly hooks: RivalHooks,
  ) {}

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

  private levels(caller: SymbolEntry, name: string, arity: number, at: number | undefined): Level[] {
    const levels: Level[] = [];
    const list = this.receivers.of(caller).list;
    for (const receiver of list) {
      const lookup = this.hooks.lookupOn(receiver, name, arity, caller);
      const level: Level = { entries: [...lookup.found.first, ...lookup.visible.first], doubts: [] };
      if (this.hierarchy.hasOpenChain(receiver.type)) level.doubts.push("open");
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
    }
    levels.push(explicit);
    const namespace = this.index.namespaceOf(caller);
    const own: Level = { entries: [...this.hooks.functions(this.index.join(namespace, name), arity, caller).first], doubts: [] };
    this.classifier(own, this.index.join(namespace, name), arity, caller);
    if (this.index.declaresTypeAlias(namespace, name)) own.doubts.push("unseen");
    // A classifier of the name that a scope between the caller and the package declares (a nested or an inner class) is bound by the type name lookup.
    const nested = this.index.resolveTypeName(caller, name, at);
    if (nested.kind === "inset" && nested.byWildcard !== true) own.entries.push(...this.constructorsOf(nested.entry, arity, caller));
    levels.push(own);
    const stars: Level = { entries: [], doubts: [] };
    for (const decl of scope.wildcards) {
      const qualified = this.index.join(decl.target, name);
      stars.entries.push(...this.hooks.functions(qualified, arity, caller).first);
      this.classifier(stars, qualified, arity, caller);
      if (this.index.declaresTypeAlias(decl.target, name) || unseenStarImport(this.index, decl)) stars.doubts.push("unseen");
    }
    levels.push(stars);
    const defaults: Level = { entries: [], doubts: [] };
    if (isDefaultImportFunction(name, arity) || isPlatformType("kotlin", name)) defaults.doubts.push("unseen");
    levels.push(defaults);
    return levels;
  }

  /** Everything a call written in `caller` could select besides `selected`, or no doubt at all when the walk holds nothing else. */
  verdict(caller: SymbolEntry, name: string, arity: number, at: number | undefined, selected: readonly SymbolEntry[]): Verdict {
    if (selected.some((entry) => entry.symbol.local === true)) return NO_VERDICT;
    const levels = this.levels(caller, name, arity, at);
    const keys = new Set(selected.map(entryKey));
    const hit = levels.findIndex((level) => level.entries.some((entry) => keys.has(entryKey(entry))));
    const rivals = new Map<string, SymbolEntry>();
    const doubts = new Set<RivalDoubt>();
    levels.forEach((level, position) => {
      const nearer = hit >= 0 && position < hit;
      // A call with no argument keeps its level against every farther one (see the header).
      if (arity === 0 && !nearer) return;
      for (const entry of level.entries) {
        if (keys.has(entryKey(entry)) || rivals.has(entryKey(entry))) continue;
        if (!nearer && this.sameAs(selected, entry)) continue;
        rivals.set(entryKey(entry), entry);
      }
      for (const doubt of level.doubts) doubts.add(doubt);
    });
    return {
      rivals: selectFirst(rivals.values()),
      doubt: ORDER.find((doubt) => doubts.has(doubt)),
      incomplete: arity !== 0 && this.index.settings.incomplete === true,
    };
  }

  /** True when `entry` has the signature of one of the selected declarations: when the nearer one is not applicable, neither is this one. */
  private sameAs(selected: readonly SymbolEntry[], entry: SymbolEntry): boolean {
    const decl: SymbolDecl = entry.symbol;
    return decl.parameters !== undefined && selected.some((one) => sameSignature(this.index, one, entry));
  }
}
