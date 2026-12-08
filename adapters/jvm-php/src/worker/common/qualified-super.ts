/**
 * Java `TypeName.super.m()` (JLS 15.12.1): when `TypeName` is a class the method is searched in its superclass, and when it is an interface in that interface; the call is never a
 * call of a static method of `TypeName` on its name (the type receiver rule, JLS 15.12.3). Whether `TypeName` is the class that holds the call, a class around it or a direct
 * superinterface of it is not checked, and neither are overriding and the choice among overloads, so the target is `heuristic` with one fixed reason.
 */
import type { CallSite } from "../types.js";
import { IMPLICIT_NODE, NOT_FOUND, unresolved } from "./call-reasons.js";
import type { Target } from "./call-caps.js";
import { QUALIFIED_SUPER_REASON } from "./edge-fact.js";
import type { Hierarchy } from "./hierarchy.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

/** What a call `typeName.super.m(...)` written in `caller` reaches. */
export function qualifiedSuperTarget(index: SymbolIndex, hierarchy: Hierarchy, caller: SymbolEntry, site: CallSite, typeName: string): Target {
  const type = index.resolveTypeName(caller, typeName, site.at);
  if (type.kind === "external") return unresolved(site, "the type named before .super is not declared in the request");
  const lookup = hierarchy.lookupMembers(type.entry, site.name, site.arity, type.entry.symbol.kind === "Interface", caller);
  if (lookup.implicit === true && lookup.found.count === 0) return unresolved(site, IMPLICIT_NODE);
  if (lookup.found.count === 0) return unresolved(site, NOT_FOUND);
  return { kind: "inset", found: lookup.found, base: "heuristic", detail: "member of the supertype that a qualified super call names", named: type.entry, ambiguityReason: QUALIFIED_SUPER_REASON };
}
