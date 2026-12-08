/**
 * What can bind a call before a member found on a farther receiver, and is not (or not fully) part of
 * the member lookup:
 *
 * - Kotlin extension functions. For each implicit receiver, in order of priority, the members of the
 *   receiver come first and then the extension callables that apply to it; only then comes the next
 *   receiver (Kotlin specification, Overload resolution, Call without an explicit receiver, step 2,
 *   and Call with an explicit receiver, steps 1-6). A member that a farther receiver provides is
 *   therefore not proven while an extension may apply to a nearer receiver.
 * - The members every type inherits from `Object` (Java) or `Any` (Kotlin): every nearer receiver has
 *   them, so they bind first (JLS 8.4.8; Kotlin specification, Declarations, Classifier declaration).
 * - Kotlin properties, which a call reaches through `invoke`.
 *
 * Extensions in the request are counted when their receiver type is a nearer receiver or one of its
 * supertypes (or is `Any` or a type parameter), or when it is a type alias, which may stand for any type.
 * That covers extension functions and extension properties (a property of function type is called through
 * `invoke`: Kotlin specification, Overload resolution, Call without an explicit receiver, step 2) and the
 * member extensions of a class. Extensions the request does not hold may come from an explicit import or a
 * star import whose target is outside it, and from the default imports of the language: of those, the ones
 * that apply to an unconstrained receiver are the list below.
 *
 * Both questions below are asked once per distinct question, so many calls of a name that thousands of
 * declarations share cost one scan between them.
 */
import type { SymbolEntry, SymbolIndex } from "./symbols.js";
import { entryKey, selectFirst, type Selection, type TypeResolution } from "./symbols.js";
import { otherUnseenStar, someOutsideStar } from "./unseen-imports.js";
import { nestedTypeOf } from "./member-types.js";
import type { Hierarchy } from "./hierarchy.js";

/** Bound of each memo; it is cleared when it is full. */
const MAX_SHADOW_MEMO = 100_000;

/**
 * Extension functions of the default imports of Kotlin (`kotlin.*`, `kotlin.annotation.*`,
 * `kotlin.collections.*`, `kotlin.comparisons.*`, `kotlin.io.*`, `kotlin.ranges.*`, `kotlin.sequences.*`,
 * `kotlin.text.*`, `java.lang.*`, `kotlin.jvm.*`) whose receiver is an unconstrained type parameter or
 * `Any?`, so that they apply to every implicit receiver, each with the number of arguments it takes (a
 * trailing lambda counts as one). The scope functions `let`, `run`, `apply`, `also`, `runCatching`, the
 * filters `takeIf` and `takeUnless` and `to` take one argument; `toString` and `hashCode` on `Any?` take none.
 *
 * Source: the Kotlin standard library reference, the function lists of
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin/ (`also`, `apply`, `let`, `run`, `runCatching`,
 * `takeIf`, `takeUnless`, `to`, `Any?.toString`, `Any?.hashCode`) and of the packages
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.collections/,
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.comparisons/,
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.io/,
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.ranges/,
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.sequences/,
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.text/ and
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.jvm/, which hold none: their extension receivers are
 * containers (`Iterable<T>`, `Sequence<T>`, `CharSequence`, `Comparator<T>`), bounded type parameters
 * (`T : Closeable?`, `T : Comparable<T>`, `C : CharSequence`) or concrete types. `Any?.equals` is not an
 * extension; `equals` is a member of `Any` and is covered by the implicit members. Constrained receivers
 * cannot apply to a declared type of the request unless it names them as supertypes, which makes its
 * graph open anyway.
 */
export const DEFAULT_IMPORT_EXTENSIONS: ReadonlyMap<string, number> = new Map([
  ["let", 1],
  ["run", 1],
  ["apply", 1],
  ["also", 1],
  ["runCatching", 1],
  ["takeIf", 1],
  ["takeUnless", 1],
  ["to", 1],
  ["toString", 0],
  ["hashCode", 0],
]);

/**
 * Extension functions of the default imports of Kotlin whose receiver is bounded by `Comparable` (`T : Comparable<T>`), each with the
 * argument counts it takes: `kotlin.ranges.coerceAtLeast`, `coerceAtMost`, `coerceIn` (a range, or two bounds), `rangeTo` and
 * `rangeUntil`. They apply to a type that has `Comparable` among its supertypes, which an enum class always has.
 *
 * Source: https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.ranges/ (the function lists of `coerceAtLeast`, `coerceAtMost`,
 * `coerceIn`, `rangeTo`, `rangeUntil`).
 */
export const COMPARABLE_DEFAULT_EXTENSIONS: ReadonlyMap<string, readonly number[]> = new Map([
  ["coerceAtLeast", [1]],
  ["coerceAtMost", [1]],
  ["coerceIn", [1, 2]],
  ["rangeTo", [1]],
  ["rangeUntil", [1]],
]);

/** The methods of `java.lang.Object` that every class has (JLS 4.3.2). */
const OBJECT_MEMBERS: ReadonlySet<string> = new Set(["equals", "hashCode", "toString", "getClass", "clone", "finalize", "notify", "notifyAll", "wait"]);

/** The members of `kotlin.Any` (Kotlin specification, Built-in types, `kotlin.Any`). */
const ANY_MEMBERS: ReadonlySet<string> = new Set(["equals", "hashCode", "toString"]);

/** The classifiers outside the request that make a type `Any` (its universal receiver), by qualified name. */
const UNIVERSAL_LIBRARY_RECEIVERS: ReadonlySet<string> = new Set(["Any", "kotlin.Any", "java.lang.Object"]);

/** The library classifiers that a type of the request has as implicit supertypes (`SymbolDecl.libraryBases`), by qualified name, with the simple name they are filed under. */
const IMPLICIT_SUPERTYPES: ReadonlyMap<string, string> = new Map([
  ["kotlin.Enum", "Enum"],
  ["java.lang.Enum", "Enum"],
  ["kotlin.Comparable", "Comparable"],
  ["java.lang.Comparable", "Comparable"],
  ["java.io.Serializable", "Serializable"],
  ["kotlin.io.Serializable", "Serializable"],
  ["kotlin.Annotation", "Annotation"],
]);

/** The receiver the worker keeps for an extension on a function type (see `kotlin/shapes.ts`). */
const FUNCTION_RECEIVER = "kotlin.Function";

/** The packages of the platform: they hold no type alias of `Any`, so a receiver named in one is the class it names. */
const PLATFORM_PREFIXES: readonly string[] = ["kotlin.", "java.", "javax."];

/**
 * The simple name that an extension whose receiver is outside the request is filed under, or `undefined` when the receiver may stand for any type. A receiver stands for what
 * it resolves to, not for its written name: `kotlin.Any` through an import alias applies to every receiver, and `kotlin.Enum` through one applies to an enum. A name that an import
 * outside the request or a qualified name gives, or a simple name that a star import outside the request may bring, may be a type alias of any type; only a classifier of the platform is known.
 */
function libraryReceiver(written: string, resolved: TypeResolution, starOutside: boolean): string | undefined {
  if (written === FUNCTION_RECEIVER) return "Function";
  const name = resolved.kind === "external" ? resolved.name : written;
  if (UNIVERSAL_LIBRARY_RECEIVERS.has(name)) return undefined;
  const implicit = IMPLICIT_SUPERTYPES.get(name);
  if (implicit !== undefined) return implicit;
  const simple = name.slice(name.lastIndexOf(".") + 1);
  if (resolved.kind === "external" && (resolved.established || written.includes("."))) return PLATFORM_PREFIXES.some((prefix) => name.startsWith(prefix)) ? simple : undefined;
  return starOutside ? undefined : simple;
}

/** What may bind a call before a member of a farther receiver. */
export interface NearerBinding {
  /** `implicit`: every nearer receiver has a member of the name; `extension`: an extension may apply to a nearer receiver. */
  readonly kind: "implicit" | "extension";
  /** The extensions of the request that may apply, for the candidate names. */
  readonly candidates: Selection;
}

/** The extensions that may bind a call whose explicit receiver is one of some types (see `Shadows.extensionSupply`). */
export interface ExtensionSupply {
  /** The extensions of the request that apply to a receiver type and take the argument count. */
  readonly candidates: readonly SymbolEntry[];
  /** True when an extension of an import outside the request, or of the default imports, may apply and the worker does not hold it. */
  readonly unseen: boolean;
}

/** True when a default-import extension of `name` takes `arity` arguments (`-1`: not countable, so any name of the list may). */
function defaultExtension(name: string, arity: number): boolean {
  const taken = DEFAULT_IMPORT_EXTENSIONS.get(name);
  return taken !== undefined && (arity < 0 || taken === arity);
}

export class Shadows {
  private readonly nearerMemo = new Map<string, NearerBinding | null>();
  private readonly supplyMemo = new Map<string, ExtensionSupply>();
  private readonly propertyMemo = new Map<string, boolean>();
  /** The keys of the callables of a name that take a call of an arity, by name and arity. */
  private readonly acceptingMemo = new Map<string, ReadonlySet<string>>();
  /** The extensions of one name, split by the receiver they apply to; built once per name. */
  private readonly extensionIndex = new Map<string, { readonly universal: SymbolEntry[]; readonly byType: Map<string, SymbolEntry[]>; readonly byLibrary: Map<string, SymbolEntry[]> }>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  private remember<V>(memo: Map<string, V>, key: string, compute: () => V): V {
    const known = memo.get(key);
    if (known !== undefined) return known;
    const found = compute();
    if (memo.size >= MAX_SHADOW_MEMO) memo.clear();
    memo.set(key, found);
    return found;
  }

  /**
   * What may bind the call `name(...)` (`arity` arguments, written in `caller`) on one of the `nearer`
   * receiver types before a member of a farther receiver, or `undefined` when nothing can.
   */
  nearerBinding(caller: SymbolEntry, name: string, arity: number, nearer: readonly SymbolEntry[]): NearerBinding | undefined {
    const language = this.index.settings.language;
    if (language !== "java" && language !== "kotlin") return undefined;
    if ((language === "java" ? OBJECT_MEMBERS : ANY_MEMBERS).has(name)) return { kind: "implicit", candidates: selectFirst([]) };
    if (language !== "kotlin") return undefined;
    const key = JSON.stringify([name, arity, caller.file.path, nearer.map(entryKey)]);
    return this.remember(this.nearerMemo, key, () => this.kotlinBinding(caller, name, arity, nearer) ?? null) ?? undefined;
  }

  private kotlinBinding(caller: SymbolEntry, name: string, arity: number, nearer: readonly SymbolEntry[]): NearerBinding | undefined {
    const { candidates, unseen } = this.extensionSupply(caller, name, arity, nearer);
    return candidates.length > 0 || unseen ? { kind: "extension", candidates: selectFirst(candidates) } : undefined;
  }

  /**
   * The extensions that may bind `name(...)` (`arity` arguments, written in `caller`) on a value of one of the `receivers` types, after the
   * members of the type: the extensions of the request whose receiver is the type, a supertype of it, `Any` or a type parameter, and what
   * the request does not hold (an extension an import outside it may bring, a default-import extension that takes the argument count).
   */
  extensionSupply(caller: SymbolEntry, name: string, arity: number, receivers: readonly SymbolEntry[]): ExtensionSupply {
    const key = JSON.stringify([name, arity, caller.file.path, receivers.map(entryKey)]);
    return this.remember(this.supplyMemo, key, () => ({
      candidates: this.applicableExtensions(name, receivers).filter((extension) => this.index.accepts(extension.symbol, arity)),
      unseen: defaultExtension(name, arity) || this.comparableDefault(name, arity, receivers) || this.outsideImport(caller, name),
    }));
  }

  /** True when `name` with `arity` arguments is a default-import extension bounded by `Comparable` and one of `nearer` has `Comparable` among its supertypes. */
  private comparableDefault(name: string, arity: number, nearer: readonly SymbolEntry[]): boolean {
    if (COMPARABLE_DEFAULT_EXTENSIONS.get(name)?.includes(arity) !== true) return false;
    return nearer.some((type) => this.libraryBasesOf(type).has("Comparable"));
  }

  /** The simple names of the library supertypes of `type` and of every type of its closure (see `SymbolDecl.libraryBases`). */
  private libraryBasesOf(type: SymbolEntry): Set<string> {
    const names = new Set<string>();
    for (const level of this.hierarchy.levels(type, true)) for (const entry of level) for (const base of entry.symbol.libraryBases ?? []) names.add(base);
    return names;
  }

  /**
   * True when a call `name(...)` of `arity` arguments written in `caller` has a declaration other than
   * `found` that could bind it if `found` were not visible: another function or method of the name, an
   * extension (function or property), a property reached through `invoke`, or an extension that an import
   * outside the request or the default imports may bring. The language goes on to such a declaration when an
   * internal member of another module is not visible (Kotlin specification, Declaration visibility).
   */
  hasAlternative(caller: SymbolEntry, name: string, arity: number, found: readonly SymbolEntry[]): boolean {
    const own = new Set(found.map(entryKey));
    // The callables of the name that take the call are listed once for the name and the arity (paid from the work budget), however many calls ask: the question is then a count, not a
    // scan of every function of that name in the request for each call. Time: one pass for each name and arity asked; memory: at most `MAX_SHADOW_MEMO` sets.
    const accepting = this.remember(this.acceptingMemo, JSON.stringify([name, arity]), () => {
      const named = this.index.callablesNamed(name);
      this.index.budget.charge(named.length + 1);
      return new Set(named.filter((entry) => this.index.accepts(entry.symbol, arity)).map(entryKey));
    });
    let others = accepting.size;
    for (const key of own) if (accepting.has(key)) others -= 1;
    if (others > 0) return true;
    if (this.index.extensionsNamed(name).length > 0 || this.index.propertiesNamed(name).length > 0) return true;
    return defaultExtension(name, arity) || this.outsideImport(caller, name);
  }

  /**
   * The extensions named `name` that may be called on a value of one of the `nearer` types: the extension whose
   * receiver is the type or a supertype of it, one on `Any` or a type parameter, and one on a type alias (which may
   * stand for any type; a written receiver that is neither a declared type nor a type alias of the request is a
   * library type, which applies only through a supertype outside the request, and that leaves the receiver's graph
   * open anyway).
   */
  private applicableExtensions(name: string, nearer: readonly SymbolEntry[]): SymbolEntry[] {
    let split = this.extensionIndex.get(name);
    if (split === undefined) {
      const universal: SymbolEntry[] = [];
      const byType = new Map<string, SymbolEntry[]>();
      const byLibrary = new Map<string, SymbolEntry[]>();
      for (const extension of this.index.extensionsNamed(name)) {
        const written = extension.symbol.receiver;
        if (extension.symbol.receiverAny === true) universal.push(extension);
        else if (written !== undefined) {
          const receiver = this.index.resolveTypeName(extension, written);
          if (receiver.kind === "inset") {
            const key = entryKey(receiver.entry);
            byType.set(key, [...(byType.get(key) ?? []), extension]);
          } else if (this.index.declaresTopLevelName(written.split(".", 1)[0] ?? written)) universal.push(extension);
          else if (this.nestedInSupertype(extension, written, byType, universal)) continue;
          else {
            // A library receiver applies to a type of the request that has it among its implicit supertypes (an enum class is a `kotlin.Enum`), and is filed under the
            // classifier it stands for (an import alias is not that name); a receiver that may stand for any type is filed with the ones that apply to every type.
            const library = libraryReceiver(written, receiver, this.outsideStar(extension));
            if (library === undefined) universal.push(extension);
            else byLibrary.set(library, [...(byLibrary.get(library) ?? []), extension]);
          }
        }
      }
      split = { universal, byType, byLibrary };
      if (this.extensionIndex.size >= MAX_SHADOW_MEMO) this.extensionIndex.clear();
      this.extensionIndex.set(name, split);
    }
    const found = new Set<SymbolEntry>(split.universal);
    if (split.byType.size > 0 || split.byLibrary.size > 0) {
      for (const type of nearer) {
        for (const level of this.hierarchy.levels(type, true)) {
          for (const entry of level) {
            for (const extension of split.byType.get(entryKey(entry)) ?? []) found.add(extension);
            for (const base of entry.symbol.libraryBases ?? []) for (const extension of split.byLibrary.get(base) ?? []) found.add(extension);
          }
        }
      }
    }
    return [...found];
  }

  /** True when a star import of the file of `extension` names a package outside the request: it may bring a type alias that stands for any type. */
  private outsideStar(extension: SymbolEntry): boolean {
    // The packages of the Java platform declare classes only; a Kotlin type alias lives in the packages of `kotlin` and of libraries.
    return otherUnseenStar(this.index, this.index.scopeOf(extension.file.path).wildcards);
  }

  /**
   * A member extension reads its receiver in the scope of its class, where the nested classifiers of the supertypes of the class are in scope (Kotlin specification,
   * Declarations, Classifier declaration). Settles a receiver that is none of the nested types of the class itself: a nested type of a supertype in the request is the
   * receiver (added to `byType`), and one that a supertype outside the request may declare makes the receiver unknown, so the extension applies to every type
   * (`universal`). Returns true when the extension is settled this way.
   */
  private nestedInSupertype(extension: SymbolEntry, written: string, byType: Map<string, SymbolEntry[]>, universal: SymbolEntry[]): boolean {
    if (extension.symbol.parent === undefined) return false;
    const owner = this.index.enclosingTypes(extension)[0];
    if (owner === undefined) return false;
    for (const level of this.hierarchy.levels(owner, true).slice(1)) {
      for (const type of level) {
        const nested = nestedTypeOf(this.index, type, written, extension);
        if (nested?.kind !== "inset") continue;
        const key = entryKey(nested.entry);
        byType.set(key, [...(byType.get(key) ?? []), extension]);
        return true;
      }
    }
    if (!this.hierarchy.hasOpenChain(owner)) return false;
    universal.push(extension);
    return true;
  }

  /**
   * True when the file imports the name explicitly, or a package or type with a star, from outside the
   * request: the import may bring an extension of that name. A target the request declares needs no
   * mark here, because its extensions are counted by `applies`.
   */
  private outsideImport(caller: SymbolEntry, name: string): boolean {
    const scope = this.index.scopeOf(caller.file.path);
    const outside = (target: string): boolean => !this.index.hasNamespace(target) && this.index.lookupTypes(target).length === 0;
    for (const decl of scope.callables.get(name) ?? []) {
      if (this.index.lookupFunctions(decl.target).length === 0 && outside(decl.target.slice(0, Math.max(0, decl.target.lastIndexOf("."))))) return true;
    }
    return someOutsideStar(this.index, scope.wildcards);
  }

  /**
   * Kotlin: true when `name`, written in `caller` as a simple name (a receiver written like a type, the property of a call `T.name(args)`), may be an extension
   * property reached through an implicit receiver: one of the request whose receiver is the type of a receiver or one of its supertypes (a top-level one, a star-imported
   * one, a member extension of a class), `Any` or a type parameter, or one that an import outside the request may bring. An extension of an implicit receiver is a
   * callable of that receiver's level, which binds before a classifier of the package or an import (Kotlin specification, Overload resolution, Call without an explicit receiver).
   */
  extensionValueBinds(caller: SymbolEntry, name: string, receivers: readonly { readonly type: SymbolEntry }[]): boolean {
    if (this.index.settings.language !== "kotlin" || receivers.length === 0) return false;
    const key = JSON.stringify(["x", name, receivers.map((receiver) => entryKey(receiver.type)), caller.file.path]);
    return this.remember(this.propertyMemo, key, () => this.applicableExtensions(name, receivers.map((receiver) => receiver.type)).some((extension) => extension.symbol.extensionProperty === true) || this.outsideImport(caller, name));
  }

  /**
   * True when a property named `name` that code in `caller` may reach is a member of one of the first
   * `through + 1` receivers (the nearer ones and the one that holds the hit): the call may then be
   * `property.invoke(...)`, which binds like a member of that receiver.
   */
  propertyBinds(caller: SymbolEntry, name: string, receivers: readonly { readonly type: SymbolEntry }[], through: number): boolean {
    if (this.index.settings.language !== "kotlin") return false;
    const properties = this.index.propertiesNamed(name);
    if (properties.length === 0) return false;
    const scope = receivers.slice(0, through + 1);
    const key = JSON.stringify([name, scope.map((receiver) => entryKey(receiver.type)), this.hierarchy.access.contextKey(caller)]);
    return this.remember(this.propertyMemo, key, () => {
      for (const receiver of scope) {
        // Each type of the receiver's closure is asked for its own properties, so the cost does not grow with the number of properties of the name.
        for (const level of this.hierarchy.levels(receiver.type, true)) {
          for (const type of level) {
            for (const property of this.index.propertiesOf(name, type)) {
              if (this.hierarchy.access.reaches(property.access === undefined ? {} : { access: property.access }, property.owner, receiver.type, caller)) return true;
            }
          }
        }
      }
      return false;
    });
  }
}
