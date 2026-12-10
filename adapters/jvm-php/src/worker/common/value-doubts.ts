/**
 * Kotlin: what may bind a name that is written like a type before the classifier it names, and what may take the arguments of `Name(args)` besides the
 * constructors of the class. The members of the receiver of a lambda, of an object expression and of a declaration with a receiver are not read, a value
 * binds before a type of the same name at every level of the scope, and the constructors of a classifier are callables of the same level as the `invoke`
 * operators of its companion object (Kotlin specification, Scopes and identifiers; Overload resolution, Callables and invoke convention).
 */
import type { CallSite } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import type { ReceiverScope } from "./receivers.js";
import type { Rivals } from "./rivals.js";
import type { Shadows } from "./shadows.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

export class ValueDoubts {
  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly shadows: Shadows,
    private readonly receivers: ReceiverScope,
    private readonly rivals: Rivals,
  ) {}

  /**
   * True when the first name of a receiver written like a type may also be a value, which binds before a type of that name: a property of an implicit
   * receiver (an enclosing type, a supertype, a companion object, an entry of an enclosing enum class), an extension property of one (top-level, star-imported or a
   * member extension; `Shadows.extensionValueBinds`), a top-level property of the package, of an explicit import or of a star import (whichever way the type is reached:
   * the file of the type, another file, an import), and, in an object expression or a declaration with a receiver that is not read, a member of that receiver, which the syntax does not show; in a lambda, which may have a receiver too, when a type of the request declares a value of the name.
   */
  mayBeValue(caller: SymbolEntry, site: CallSite, typeName: string): boolean {
    const [head = typeName, ...tail] = typeName.split(".");
    return this.headMayBeValue(caller, site, head) || (tail.length > 0 && this.staticValueBinds(caller, site, head, tail));
  }

  /**
   * The segments after the head of a qualified receiver (`A.B.m()`): a value of the static scope of the classifier bound so far binds before a classifier of the same name, as a value
   * binds before a type for a name written alone. The static scope of a classifier is its companion object, itself when it is an object, and its entries when it is an enum class;
   * a supertype outside the request of one of them may declare a property of the name. A name before the last that is no classifier of the request asks nothing.
   */
  private staticValueBinds(caller: SymbolEntry, site: CallSite, head: string, tail: readonly string[]): boolean {
    let prefix = head;
    for (const segment of tail) {
      const bound = this.index.resolveTypeName(caller, prefix, site.at);
      if (bound.kind === "inset" && [bound.entry, ...bound.others].some((type) => this.scopeHasValue(caller, type, segment))) return true;
      prefix = `${prefix}.${segment}`;
    }
    return false;
  }

  private scopeHasValue(caller: SymbolEntry, type: SymbolEntry, name: string): boolean {
    const companion = this.index.companionOf(type);
    const own = type.symbol.singleton === true || this.index.hasImplicitMember(type, "entries");
    const scope = [...(own ? [type] : []), ...(companion === undefined ? [] : [companion])].map((entry) => ({ type: entry }));
    if (scope.length === 0) return false;
    return scope.some((receiver) => this.hierarchy.hasOpenChain(receiver.type)) || this.shadows.propertyBinds(caller, name, scope, scope.length - 1) || this.shadows.extensionValueBinds(caller, name, scope);
  }

  private headMayBeValue(caller: SymbolEntry, site: CallSite, head: string): boolean {
    const { list, opaque, gap } = this.receivers.of(caller);
    // The members of an object expression's supertypes and of a declaration's receiver are not read, and neither are those of a receiver that is not a declared type (a library type, a
    // type parameter, `Any`) or that a local class reaches past an extension function or an anonymous body. A lambda may have a receiver (`with(x) { }`), which the syntax does not show:
    // its members are known only through a type of the request that declares a value of the name (a receiver outside the request is a residual; see the analyzer's limits).
    if (opaque || [site.memberScope, gap].some((scope) => scope === "anonymous" || scope === "receiver")) return true;
    if ([site.memberScope, gap].includes("lambda") && (this.index.propertiesNamed(head).length > 0 || this.index.extensionsNamed(head).length > 0)) return true;
    // A property of the package, of an explicit import or of a star import is a value of the name, and a value binds before the classifier of the name at its level, in the file
    // of the classifier and in every other file, and through an import (a top-level value is a property of the package that its file declares in).
    if (this.rivals.topLevelValue(caller, head, site.at, true)) return true;
    // A supertype outside the request may declare a property of the name, which no declaration of the request shows.
    return list.length > 0 && (list.some((receiver) => this.hierarchy.hasOpenChain(receiver.type)) || this.shadows.propertyBinds(caller, head, list, list.length - 1) || this.shadows.extensionValueBinds(caller, head, list));
  }

  /**
   * True when `Name(args)` may call an invoke operator of the companion object of the class instead of one of its constructors: a member of the companion
   * (an inherited one included), an extension on it, or something an open supertype or an import outside the request may declare. An inapplicable constructor
   * does not end the walk.
   */
  companionMayInvoke(caller: SymbolEntry, type: SymbolEntry, arity: number): boolean {
    const companion = this.index.companionOf(type);
    if (companion === undefined) return false;
    if (this.hierarchy.hasOpenChain(companion)) return true;
    const lookup = this.hierarchy.lookupMembers(companion, "invoke", arity, true, caller);
    if (lookup.found.count > 0 || lookup.visible.count > 0) return true;
    const supply = this.shadows.extensionSupply(caller, "invoke", arity, [companion]);
    return supply.candidates.length > 0 || supply.unseen;
  }
}
