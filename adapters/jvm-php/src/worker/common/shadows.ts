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
 * supertypes (or is `Any` or a type parameter). Extensions the request does not hold may come from an
 * explicit import or a star import whose target is outside it, and from the default imports of the
 * language: of those, the ones that apply to an unconstrained receiver are the list below.
 */
import type { SymbolEntry, SymbolIndex } from "./symbols.js";
import { entryKey, selectFirst, type Selection } from "./symbols.js";
import type { Hierarchy } from "./hierarchy.js";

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

/** The methods of `java.lang.Object` that every class has (JLS 4.3.2). */
const OBJECT_MEMBERS: ReadonlySet<string> = new Set(["equals", "hashCode", "toString", "getClass", "clone", "finalize", "notify", "notifyAll", "wait"]);

/** The members of `kotlin.Any` (Kotlin specification, Built-in types, `kotlin.Any`). */
const ANY_MEMBERS: ReadonlySet<string> = new Set(["equals", "hashCode", "toString"]);

/** What may bind a call before a member of a farther receiver. */
export interface NearerBinding {
  /** `implicit`: every nearer receiver has a member of the name; `extension`: an extension may apply to a nearer receiver. */
  readonly kind: "implicit" | "extension";
  /** The extensions of the request that may apply, for the candidate names. */
  readonly candidates: Selection;
}

export class Shadows {
  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /**
   * What may bind the call `name(...)` (`arity` arguments, written in `caller`) on one of the `nearer`
   * receiver types before a member of a farther receiver, or `undefined` when nothing can.
   */
  nearerBinding(caller: SymbolEntry, name: string, arity: number, nearer: readonly SymbolEntry[]): NearerBinding | undefined {
    const language = this.index.settings.language;
    if (language !== "java" && language !== "kotlin") return undefined;
    if ((language === "java" ? OBJECT_MEMBERS : ANY_MEMBERS).has(name)) return { kind: "implicit", candidates: selectFirst([]) };
    if (language !== "kotlin") return undefined;
    const applicable = this.index.extensionsNamed(name).filter((extension) => this.index.accepts(extension.symbol, arity) && nearer.some((type) => this.applies(extension, type)));
    if (applicable.length > 0) return { kind: "extension", candidates: selectFirst(applicable) };
    return DEFAULT_IMPORT_EXTENSIONS.get(name) === arity || this.outsideImport(caller, name) ? { kind: "extension", candidates: selectFirst([]) } : undefined;
  }

  /** True when an extension of `extension` may be called on a value of `type`: its receiver is the type or a supertype of it, or `Any`, or a type parameter. */
  private applies(extension: SymbolEntry, type: SymbolEntry): boolean {
    if (extension.symbol.receiverAny === true) return true;
    const written = extension.symbol.receiver;
    if (written === undefined) return false;
    const receiver = this.index.resolveTypeName(extension, written);
    if (receiver.kind !== "inset") return false;
    return this.hierarchy.levels(type, true).some((level) => level.some((entry) => entryKey(entry) === entryKey(receiver.entry)));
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
    return scope.wildcards.some((decl) => outside(decl.target));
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
    for (const receiver of receivers.slice(0, through + 1)) {
      const closure = new Set(this.hierarchy.levels(receiver.type, true).flat().map(entryKey));
      for (const property of properties) {
        if (closure.has(entryKey(property.owner)) && this.hierarchy.access.reaches(property.access === undefined ? {} : { access: property.access }, property.owner, receiver.type, caller)) return true;
      }
    }
    return false;
  }
}
