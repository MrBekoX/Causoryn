/**
 * The implicit receivers of a call without a receiver: the types whose members the call can reach by
 * its simple name, innermost first.
 *
 * - Each enclosing type, followed by its companion object (Kotlin) and the companion objects of its
 *   superclasses in inheritance order (Kotlin specification, Overload resolution, Receivers: priorities).
 * - The receiver of a Kotlin extension function or extension property is the nearest implicit receiver,
 *   before the dispatch receiver of a member extension (Kotlin specification, Overload resolution,
 *   Receivers: "if a function or a property is an extension, this parameter of the extension is also
 *   available inside the extension declaration"). A receiver that is not a type declared in the
 *   request (a library type, a type parameter, a type alias, a function type) leaves the list `opaque`: its members and
 *   its extensions may bind the name first, so nothing below it is proven.
 * - A type declared inside an object expression, a lambda that may have a receiver or an extension function
 *   keeps its own receivers first; the receivers behind it, and the rungs below them, are reached past the
 *   scope that lies between (`SymbolDecl.outerScope`), so they carry its `gap`.
 * - The instance of an outer type is a receiver only inside an `inner` class, a local class (which
 *   captures the enclosing instance) and an object, or where the outer type is an object (Kotlin
 *   specification, Declarations, Classifier declaration: nested and inner classifiers); from a
 *   nested class, an object or a companion object only the companions of the outer types are reachable
 *   (the static scope). An enum that such a class is nested in keeps its `values` and `valueOf`
 *   reachable, as a `static` receiver.
 */
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";
import type { Hierarchy } from "./hierarchy.js";
import type { SymbolDecl } from "../types.js";

/** What may bind a name between a type and the type that holds it (see `SymbolDecl.outerScope`). */
export type ScopeGap = NonNullable<SymbolDecl["outerScope"]>;

/** One receiver: the type, and why it is one. */
export interface Receiver {
  readonly type: SymbolEntry;
  /** `static`: only the static members of the type are reachable (no instance of it is available). */
  readonly kind: "type" | "companion" | "superclass-companion" | "static";
  /** Set when something between the call and this receiver may bind a name first: a type nearer than it was declared past an anonymous body, a lambda or an extension function. */
  readonly gap?: ScopeGap;
}

/** The receivers of a call. */
export interface ImplicitReceivers {
  readonly list: readonly Receiver[];
  /** True when a receiver is a type that the request does not declare, so the members the list cannot show may bind first. */
  readonly opaque: boolean;
  /** The first gap on the way out: whatever is reached past the receivers (the rungs below them) is reached past it too. */
  readonly gap?: ScopeGap;
}

const NONE: ImplicitReceivers = { list: [], opaque: false };

/** Bound of the memo of receivers by caller; it is cleared when it is full. */
const MAX_RECEIVER_MEMO = 100_000;

/** The implicit members of a Kotlin enum class that are reachable from a class nested in it (its static scope). */
export const KOTLIN_STATIC_MEMBERS: ReadonlySet<string> = new Set(["values", "valueOf", "entries"]);

export class ReceiverScope {
  private readonly memo = new Map<string, ImplicitReceivers>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /** The receivers of a call written in `caller`. */
  of(caller: SymbolEntry): ImplicitReceivers {
    if (this.index.settings.bareCallsReachMembers === false) return NONE;
    const key = entryKey(caller);
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    const found = this.compute(caller);
    if (this.memo.size >= MAX_RECEIVER_MEMO) this.memo.clear();
    this.memo.set(key, found);
    return found;
  }

  private compute(caller: SymbolEntry): ImplicitReceivers {
    const language = this.index.settings.language;
    const kotlin = language === "kotlin";
    const java = language === "java";
    const list: Receiver[] = [];
    const seen = new Set<string>();
    let gap: ScopeGap | undefined;
    const add = (type: SymbolEntry | undefined, kind: Receiver["kind"]): void => {
      if (type === undefined || seen.has(entryKey(type))) return;
      seen.add(entryKey(type));
      list.push({ type, kind, ...(gap === undefined ? {} : { gap }) });
    };
    let opaque = false;
    const written = caller.symbol.receiver;
    if (kotlin && written !== undefined) {
      const resolved = caller.symbol.receiverAny === true ? undefined : this.index.resolveTypeName(caller, written);
      if (resolved?.kind === "inset") add(resolved.entry, "type");
      else opaque = true;
    }
    // Java JLS 8.1.3 / 15.12.3: a static method has no `this` instance; only static members of enclosing types are reachable.
    let instance: boolean = !(java && caller.symbol.isStatic === true);
    for (const type of this.index.enclosingTypes(caller)) {
      const available: boolean = java ? instance : !kotlin || instance || type.symbol.singleton === true;
      if (available) add(type, "type");
      else if (java || type.symbol.implicitMembers !== undefined) add(type, "static");
      add(this.index.companionOf(type), "companion");
      for (const superclass of this.hierarchy.superclassesOf(type)) add(this.index.companionOf(superclass), "superclass-companion");
      // What lies between this type and the one that holds it may bind a name before that one (an object expression, a lambda with a receiver, an extension function).
      gap ??= type.symbol.outerScope;
      instance = java
        ? available && (type.symbol.instanceMember === true || (type.symbol.visible !== undefined && type.symbol.staticMember !== true))
        : available && (type.symbol.inner === true || type.symbol.local === true);
    }
    return { list, opaque, ...(gap === undefined ? {} : { gap }) };
  }
}
