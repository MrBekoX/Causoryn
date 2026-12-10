/**
 * What a lookup of members or constructors answers, and what decides whether the declarations it found are proven (`Reach`, `Doubt`). Shared by the hierarchy that
 * answers the lookups and by the call ladder that reads them.
 */
import { NO_SELECTION, type Selection } from "./symbols.js";

/**
 * What decides whether the declarations a lookup found are proven. Access is modelled (`MemberAccess`:
 * only a declaration that is a member of the receiver type and that the caller may reach is a
 * candidate), but overriding, sub-interface defaults, abstract against concrete and trait conflict
 * resolution are not, so the worker proves a declaration only by uniqueness: a declaration of the
 * receiver type itself keeps its level (`own`); any other one (an inherited member, a member of a
 * trait) is proven only when it is the single candidate of its name in the whole supertype graph
 * (`visible`), that graph is closed (`open` is false: no supertype outside the request, no cut, no
 * binding that an incomplete request leaves unproven) and no trait adaptation applies (`adapted`).
 */
export interface Reach {
  /** True when the declarations found belong to the start type itself (it is included in the lookup). */
  readonly own: boolean;
  /** Every declaration of the name that the supertype graph of the start type holds, the found ones included. */
  readonly visible: Selection;
  /** True when the supertype graph of the start type is not closed (see `Hierarchy.hasOpenChain`). */
  readonly open: boolean;
  /** True when a trait `use` with an adaptation block lies in the supertype graph of the start type (PHP). */
  readonly adapted: boolean;
}

/** Why a declaration that is not the receiver's own is not proven; checked in this order. */
export type Doubt = "implicitDeclaration" | "several" | "open" | "adapted";

/** The first reason (if any) that keeps the declarations of `reach` from being proven. */
export function doubtOf(reach: Reach & { readonly implicit?: true }): Doubt | undefined {
  if (reach.implicit === true) return "implicitDeclaration";
  if (reach.own) return undefined;
  if (reach.visible.count > 1) return "several";
  if (reach.open) return "open";
  return reach.adapted ? "adapted" : undefined;
}

/** The reach of a declaration of the receiver type itself: nothing else decides. */
export const OWN_REACH = (found: Selection): Reach => ({ own: true, visible: found, open: false, adapted: false });

/** The constructors a call can reach. */
export interface ConstructorLookup {
  /** True when the type (or, where constructors are inherited, the nearest supertype that has any) declares a constructor. */
  readonly declared: boolean;
  /** The declared constructors that accept the argument count. */
  readonly matching: Selection;
  /** What decides whether the constructors that were found are proven (see `Reach`; the visible declarations are the constructors of the supertype graph). */
  readonly reach: Reach;
  /** PHP: constructors that accept the argument count exist, and the code that makes the call may reach none of them (private or protected). */
  readonly unreachable?: true;
}

export const NO_CONSTRUCTORS: ConstructorLookup = { declared: false, matching: NO_SELECTION, reach: OWN_REACH(NO_SELECTION) };

/** The members of a name that a lookup found, and what decides whether they are proven. */
export interface MemberLookup extends Reach {
  /** The declarations of the first step of the lookup order of the language that has any: the target a call is given. */
  readonly found: Selection;
  /**
   * True when the start type has a member of the name that it does not declare (an enum's `values`, a record's
   * accessor, see `SymbolDecl.implicitMembers`) and declares none of that name itself: the call binds that member,
   * which is not a graph node, and nothing in another receiver is a candidate (JLS 15.12.1, 8.9.3, 8.10.3). `found`
   * then holds only what a supertype declares under the name (the declaration the implicit member implements or
   * overrides), which is a candidate that is never proven.
   */
  readonly implicit?: true;
}

export const NO_MEMBERS: MemberLookup = { found: NO_SELECTION, ...OWN_REACH(NO_SELECTION), own: false };
export const IMPLICIT_MEMBERS: MemberLookup = { ...NO_MEMBERS, implicit: true };
