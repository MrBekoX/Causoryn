/**
 * PHP calls that the language refuses at run time. A call that PHP rejects binds no declaration, so it is never `verified`:
 * it is `unresolved` with a fixed reason (or only `heuristic` where the worker cannot tell).
 *
 * - A call written with `::` that reaches an abstract method, or a method of an interface, throws `Cannot call abstract method`
 *   (Zend `zend_std_get_static_method` ends with `zend_abstract_method_call`; PHP manual, Classes and Objects, Class Abstraction).
 *   `static::` and `$this->` dispatch to the override of the class of the object and are not refused here.
 * - A call written with `::` that reaches a non-static method needs a `$this` that is an instance of the named class
 *   (`ZEND_INIT_STATIC_METHOD_CALL` accepts it only when `Z_OBJCE(EX(This))` is an instance of the class; otherwise
 *   `zend_non_static_method_call` throws `Non-static method C::m() cannot be called statically`; PHP 8.0 removed the permission,
 *   UPGRADING 8.0, "Calling non-static methods statically"). A magic `__callStatic` does not take it: the method that was found is used.
 * - `$this->m()` in a static method throws `Using $this when not in object context` (PHP manual, Classes and Objects, Static Keyword).
 * - `new` of an interface, a trait, an enum or an abstract class throws `Cannot instantiate ...` (Zend `object_init_ex`; PHP manual,
 *   Classes and Objects, Class Abstraction; Interfaces; Traits; Enumerations).
 *
 * Code that runs in a closure, an anonymous class or a trait may have another `$this` and class scope than the declaration that holds it:
 * the call site carries its own cap (`CallSite.memberScope`) and these rules do not claim more than the cap does.
 */
import type { CallSite } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

export const ABSTRACT_CALL_REASON =
  "PHP throws an Error (Cannot call abstract method): a call written with :: that reaches an abstract method, or a method of an interface, binds no declaration";
export const NO_THIS_REASON =
  "PHP 8 throws an Error (Non-static method cannot be called statically): a non-static method called with :: needs a $this that is an instance of the named class, and the code that makes the call has none";
export const THIS_IN_STATIC_REASON = "PHP throws an Error (Using $this when not in object context): a static method has no $this";
export const NOT_INSTANTIABLE_REASON =
  "PHP throws an Error (Cannot instantiate): an interface, a trait, an enum and an abstract class cannot be created with new";

/** What the rules say about a call: refused by the language, or not provable because a supertype is outside the request. */
export type RuntimeVerdict = { readonly kind: "rejected"; readonly reason: string } | { readonly kind: "open" } | undefined;

/** True for a method that has no body: an abstract method or a method of an interface. */
function bodiless(entry: SymbolEntry): boolean {
  return entry.symbol.isAbstract === true;
}

/** True when code in `type` is the class `of` or a subtype of it (interfaces and parents, as `instanceof` sees them). */
function sameOrSubtype(hierarchy: Hierarchy, type: SymbolEntry, of: SymbolEntry): boolean {
  return hierarchy.levels(type, true).some((level) => level.some((entry) => entryKey(entry) === entryKey(of)));
}

/**
 * What PHP does with the call `site`, written in `caller`, that selects `found` (all of them: the call is refused only when every
 * candidate is). `named` is the class that a `Name::` call is written on.
 */
export function judgeCall(index: SymbolIndex, hierarchy: Hierarchy, caller: SymbolEntry, site: CallSite, found: readonly SymbolEntry[], named: SymbolEntry | undefined): RuntimeVerdict {
  if (index.settings.language !== "php" || found.length === 0) return undefined;
  if (site.memberScope === "closure" || site.memberScope === "anonymous") return undefined;
  const scope = index.enclosingTypes(caller)[0];
  const inTrait = scope?.symbol.trait === true;
  // A function, and a static method, run without `$this`.
  const withoutThis = caller.symbol.kind !== "Method" || caller.symbol.isStatic === true;
  const arrow = site.text.includes("->");
  if (arrow) {
    return site.receiver.kind === "self" && withoutThis ? { kind: "rejected", reason: THIS_IN_STATIC_REASON } : undefined;
  }
  const lateBound = site.text.toLowerCase().startsWith("static::");
  if (!lateBound && !inTrait && found.every(bodiless)) return { kind: "rejected", reason: ABSTRACT_CALL_REASON };
  if (!found.every((entry) => entry.symbol.kind === "Method" && entry.symbol.isStatic !== true)) return undefined;
  if (withoutThis) return { kind: "rejected", reason: NO_THIS_REASON };
  // `self::` and `parent::` name the class of the code (or its parent), which any `$this` of it is an instance of; a trait runs in a class that it does not tell.
  if (site.receiver.kind !== "type" || named === undefined || scope === undefined || inTrait) return undefined;
  if (sameOrSubtype(hierarchy, scope, named)) return undefined;
  return hierarchy.hasOpenChain(scope) ? { kind: "open" } : { kind: "rejected", reason: NO_THIS_REASON };
}

/** The reason `new` of `type` is refused, when it is: an interface, a trait, an enum or an abstract class. */
export function judgeConstruct(index: SymbolIndex, site: CallSite, type: SymbolEntry): string | undefined {
  if (index.settings.language !== "php") return undefined;
  const closed = type.symbol.kind === "Interface" || type.symbol.isEnum === true || type.symbol.isAbstract === true;
  if (!closed) return undefined;
  // `new static` names the class of the call, which may be a concrete subtype; `new self` in a trait names the class that uses it.
  if (site.relative === true && site.text.toLowerCase() === "new static") return undefined;
  if (site.relative === true && type.symbol.trait === true) return undefined;
  return NOT_INSTANTIABLE_REASON;
}
