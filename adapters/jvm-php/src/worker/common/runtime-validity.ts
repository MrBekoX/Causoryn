/**
 * PHP calls that the language refuses at run time. A call that PHP rejects binds no declaration, so it is never `verified`:
 * it is `unresolved` with a fixed reason, or only `heuristic` where the code that makes the call may run with another `$this` or class
 * scope than the declaration that holds it and the worker cannot tell. The rules are asked of every call site, with the scope that site
 * really has (`CallSite.thisKind`: a closure that is not `static` can be rebound, a `static` closure and a static method have no
 * `$this`, a method of an anonymous class has that object as `$this`, a method of a trait runs in a class that uses it).
 *
 * - A call written with `Name::` that reaches an abstract method, or a method of an interface, throws `Cannot call abstract method` in every scope:
 *   the class is named, so neither `$this` nor the class scope decides (Zend `zend_std_get_static_method` ends with `zend_abstract_method_call`;
 *   PHP manual, Classes and Objects, Class Abstraction). `self::` and `parent::` name the class of the code, which a closure may rebind and a
 *   trait takes from the class that uses it, and `static::` and `$this->` dispatch to the override of the class of the object: those are not refused here.
 * - A call written with `::` that reaches a non-static method needs a `$this` that is an instance of the named class (`ZEND_INIT_STATIC_METHOD_CALL`
 *   accepts it only when `instanceof_function(Z_OBJCE(EX(This)), ce)` holds; otherwise `zend_non_static_method_call` throws `Non-static method
 *   C::m() cannot be called statically`; UPGRADING 8.0, "Calling non-static methods statically"). `instanceof` never sees a trait
 *   (`instanceof_function_slow` walks the parent chain and the interfaces), so a trait is never the class of a `$this`. A magic `__callStatic`
 *   does not take the call: the method that was found is used.
 * - `$this->m()` where no `$this` exists throws `Using $this when not in object context` (PHP manual, Classes and Objects, Static Keyword; a
 *   `static` closure: Anonymous functions).
 * - `new` of an interface, a trait, an enum or an abstract class throws `Cannot instantiate ...` (Zend `object_init_ex`).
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
export const NO_CONSTRUCTOR_REASON = "PHP throws an Error (Cannot call constructor): parent::__construct() is called, but no class in the parent chain declares a constructor";

/**
 * What the rules say about a call: refused by the language; not provable because a supertype is outside the request (`open`) or because the
 * `$this` of the code that makes the call is not told (`thisObject`); or an abstract method of a trait that a concrete method of the parent
 * chain outranks (`retarget`, the concrete declarations).
 */
export type RuntimeVerdict =
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "open" }
  | { readonly kind: "thisObject" }
  | { readonly kind: "retarget"; readonly entries: readonly SymbolEntry[] }
  | undefined;

/** Most types looked at when `instanceof` is asked. */
const MAX_INSTANCEOF_SCAN = 512;

/** True for a method that has no body: an abstract method or a method of an interface. */
function bodiless(entry: SymbolEntry): boolean {
  return entry.symbol.isAbstract === true;
}

/**
 * Whether an object of the class `type` is an `instanceof` the class `of`: `yes` and `no` are proven, `maybe` when the scan is cut. It walks the
 * parent chain and the interfaces only, as `instanceof_function_slow` does: a trait is never an `instanceof` target, whatever class uses it.
 */
function instanceOf(hierarchy: Hierarchy, type: SymbolEntry, of: SymbolEntry): "yes" | "no" | "maybe" {
  const seen = new Set<string>();
  const queue: SymbolEntry[] = [type];
  for (let at = 0; at < queue.length; at += 1) {
    const entry = queue[at] as SymbolEntry;
    if (seen.has(entryKey(entry))) continue;
    seen.add(entryKey(entry));
    if (entryKey(entry) === entryKey(of)) return of.symbol.trait === true ? "no" : "yes";
    if (seen.size > MAX_INSTANCEOF_SCAN) return "maybe";
    const links = hierarchy.supertypesOf(entry);
    if (links.parent !== undefined) queue.push(links.parent);
    queue.push(...links.interfaces);
  }
  return "no";
}

/** What an `instanceof` of `named` says of code whose `$this` is an object of `types`: `no` only when every type of them is proven not to be one and none has a supertype outside the request. */
function thisIs(hierarchy: Hierarchy, types: readonly SymbolEntry[], named: SymbolEntry): "yes" | "no" | "maybe" {
  if (named.symbol.trait === true) return "no";
  let unknown = false;
  for (const type of types) {
    const answer = instanceOf(hierarchy, type, named);
    if (answer === "yes") return "yes";
    unknown ||= answer === "maybe" || hierarchy.hasOpenChain(type);
  }
  return unknown ? "maybe" : "no";
}

/** The concrete methods of the name that the parent chain of `scope` declares, when the abstract methods `found` all belong to traits (`zend_add_trait_method`: an abstract trait method does not replace an inherited concrete one). */
function inheritedConcrete(index: SymbolIndex, hierarchy: Hierarchy, caller: SymbolEntry, scope: SymbolEntry, site: CallSite, found: readonly SymbolEntry[]): readonly SymbolEntry[] {
  const inTraits = found.every((entry) => entry.symbol.parent !== undefined && index.entryOf(entry.file.path, entry.symbol.parent)?.symbol.trait === true);
  if (!inTraits) return [];
  // The first level of the parent chain that holds a concrete method of the name: an abstract trait method at a nearer level does not stop the search.
  return hierarchy.firstConcrete(scope, site.name, site.arity, caller, (entry) => !bodiless(entry));
}

/**
 * What PHP does with the call `site`, written in `caller`, that selects `found` (all of them: the call is refused only when every
 * candidate is). `named` is the class that a `Name::` call is written on.
 */
export function judgeCall(index: SymbolIndex, hierarchy: Hierarchy, caller: SymbolEntry, site: CallSite, found: readonly SymbolEntry[], named: SymbolEntry | undefined): RuntimeVerdict {
  if (index.settings.language !== "php" || found.length === 0) return undefined;
  const scope = index.enclosingTypes(caller)[0];
  const inTrait = scope?.symbol.trait === true;
  // The innermost body that holds the call: a function and a static method have no `$this`; a closure may be rebound (`thisKind`).
  const frame = site.thisKind ?? (caller.symbol.kind !== "Method" || caller.symbol.isStatic === true ? "none" : "object");
  if (site.text.includes("->")) return site.receiver.kind === "self" && frame === "none" ? { kind: "rejected", reason: THIS_IN_STATIC_REASON } : undefined;
  const onType = site.receiver.kind === "type";
  // `self::` and `parent::` name the class of the code: not told in a closure (rebindable) or a trait (the class that uses it); `static::` is the class of the object.
  const classOfCode = !onType && !inTrait && site.memberScope !== "closure" && !site.text.toLowerCase().startsWith("static::");
  if ((onType || classOfCode) && found.every(bodiless)) {
    const owner = onType ? named : scope;
    const concrete = owner === undefined ? [] : inheritedConcrete(index, hierarchy, caller, owner, site, found);
    if (concrete.length > 0) return { kind: "retarget", entries: concrete };
    // A trait or a parent outside the request may supply the method: a member that a trait inserts overrides the inherited one (manual, Traits, Precedence).
    const open = owner !== undefined && hierarchy.hasOpenChain(owner) && found.every((entry) => entry.symbol.parent !== owner.symbol.qualifiedName && entry.symbol.parent !== undefined);
    return open ? { kind: "open" } : { kind: "rejected", reason: ABSTRACT_CALL_REASON };
  }
  if (!found.every((entry) => entry.symbol.kind === "Method" && entry.symbol.isStatic !== true)) return undefined;
  if (frame === "none") return { kind: "rejected", reason: NO_THIS_REASON };
  if (!onType || named === undefined) return undefined;
  // From here on the call names a class and a non-static method, and the `$this` of the code decides.
  if (frame === "bindable") return named.symbol.trait === true ? { kind: "rejected", reason: NO_THIS_REASON } : { kind: "thisObject" };
  if (frame === "anonymous") {
    const bases = (site.anonymousBases ?? []).map((base) => index.resolveTypeName(caller, base, site.at));
    const types = bases.flatMap((base) => (base.kind === "inset" ? [base.entry] : []));
    const answer = thisIs(hierarchy, types, named);
    // A supertype that the request does not declare may be, or extend, the named class.
    const unknown = bases.length > types.length && named.symbol.trait !== true;
    return answer === "yes" ? undefined : answer === "maybe" || unknown ? { kind: "open" } : { kind: "rejected", reason: NO_THIS_REASON };
  }
  if (scope === undefined) return undefined;
  if (inTrait) return named.symbol.trait === true ? { kind: "rejected", reason: NO_THIS_REASON } : { kind: "thisObject" };
  const answer = thisIs(hierarchy, [scope], named);
  if (answer === "yes") return undefined;
  // A subtype of the class of the code may be the object that runs it.
  // A class whose supertype is outside the request may extend the class of the code as well.
  if (answer === "no" && (instanceOf(hierarchy, named, scope) !== "no" || hierarchy.hasOpenChain(named))) return { kind: "thisObject" };
  return answer === "maybe" ? { kind: "open" } : { kind: "rejected", reason: NO_THIS_REASON };
}

/** The reason `new` of `type` is refused, when it is: an interface, a trait, an enum or an abstract class. */
export function judgeConstruct(index: SymbolIndex, site: CallSite, type: SymbolEntry): string | undefined {
  if (index.settings.language !== "php") return undefined;
  const closed = type.symbol.kind === "Interface" || type.symbol.isEnum === true || type.symbol.isAbstract === true;
  if (!closed) return undefined;
  // `new static` names the class of the call, which may be a concrete subtype; `new self` in a trait names the class that uses it.
  // An enum is final (manual, Enumerations): `static` in one is the enum itself, which no `new` can create.
  if (site.relative === true && site.text.toLowerCase() === "new static" && type.symbol.isEnum !== true) return undefined;
  if (site.relative === true && type.symbol.trait === true) return undefined;
  return NOT_INSTANTIABLE_REASON;
}
