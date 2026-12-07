/**
 * The caps of the call ladder: what keeps a target that the search found from being `verified`. A cap changes only a verified target, to `heuristic`
 * with the fixed reason of its doubt (`DOUBT_REASONS`); the first cap applied keeps its reason. The caps that need the symbol index (the anonymous
 * supertypes of Java, the conditional declarations and the trait users of PHP) are the methods of `ScopeCaps`.
 */
import type { Resolution } from "../facts.js";
import type { CallSite } from "../types.js";
import {
  CLOSURE_REASON,
  DOUBT_REASONS,
  HIDDEN_RECEIVER_REASON,
  TRAIT_MEMBER_REASON,
  TRAIT_SCOPE_REASON,
} from "./edge-fact.js";
import type { Doubt, Hierarchy } from "./hierarchy.js";
import { entryKey, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Why a target that the search found is not proven: a `Doubt` of the lookup, or something that may bind the call first and is not a graph node. */
export type Bound = Doubt | "unseen" | "extension" | "implicit" | "local" | "localExtension" | "valueReceiver" | "callShape" | "anonymousType" | "invoke" | "conditional" | "property" | "receiver" | "internal" | "sourceSet" | "typeName" | "thisObject";

/** The outcome of resolving one call site. */
export type Target =
  | {
      readonly kind: "inset";
      readonly found: Selection;
      readonly base: Resolution;
      readonly detail: string;
      readonly ambiguityReason?: string;
      /** The candidates an ambiguity names, when they are more than the declarations found (the other visible declarations). */
      readonly candidates?: readonly string[];
      /** Kotlin: true when the call is `Name(args)` of a class that declares no constructor taking arguments, so it may be an invoke operator or another callable. */
      readonly viaInvoke?: true;
    }
  | { readonly kind: "external"; readonly name: string; readonly resolution: Resolution; readonly detail: string };

/** The target that is a declaration of the request. */
export type Inset = Extract<Target, { kind: "inset" }>;

const ANONYMOUS_REASON =
  "the call is inside an anonymous class body or an object expression, whose own members and supertypes may bind the name instead of the enclosing type";
const LAMBDA_REASON = "the call is inside a lambda, and a lambda receiver may bind the name instead of the enclosing type";
const SCOPE_REASONS: Readonly<Record<NonNullable<CallSite["memberScope"]>, string>> = {
  anonymous: ANONYMOUS_REASON,
  lambda: LAMBDA_REASON,
  closure: CLOSURE_REASON,
  trait: TRAIT_SCOPE_REASON,
  receiver: HIDDEN_RECEIVER_REASON,
};

/** A target found where something else may bind the name is not proven (only `heuristic`): a lambda or an anonymous body. */
export function boundByScope(site: CallSite, target: Inset, scope: CallSite["memberScope"] = site.memberScope): Target {
  if (scope === undefined) return target;
  const reason = scope === "trait" && (site.receiver.kind === "self" || site.receiver.kind === "super") ? TRAIT_MEMBER_REASON : SCOPE_REASONS[scope];
  return { ...target, base: "heuristic", ambiguityReason: reason };
}

/**
 * A target that a doubt keeps from being proven is only `heuristic`, with the fixed reason of that doubt: several declarations of the name are visible
 * (`candidates` names them), a supertype outside the request, or in an incomplete request one bound through a wildcard import, may declare the name, a trait
 * adaptation applies, or something that is not a graph node may bind the call first (an extension function, a member every receiver inherits from Object or
 * Any, a local declaration, a property). The request being complete does not matter.
 */
export function boundByDoubt(doubt: Bound | undefined, target: Target, candidates?: readonly string[]): Target {
  if (doubt === undefined || target.kind !== "inset" || target.base !== "verified") return target;
  const reason = DOUBT_REASONS[doubt];
  return { ...target, base: "heuristic", ambiguityReason: reason, ...((doubt === "several" || doubt === "extension") && candidates !== undefined ? { candidates } : {}) };
}

/** The caps that read the symbol index and the hierarchy. */
export class ScopeCaps {
  private traitUsers: Map<string, SymbolEntry[]> | undefined;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /**
   * Java: a type name written in the body of an anonymous class (`new K()`, `K.f()`) is read in the scope of the anonymous class, where the member types of its
   * supertypes hide a type of the package or an imported one (JLS 15.9.5, 8.5, 6.4.1). It is proven only when every anonymous class around the call has a supertype
   * of the request that has no member type of the name, declared or inherited, and no supertype outside the request.
   */
  anonymousSupers(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (this.index.settings.language !== "java" || site.memberScope !== "anonymous" || target.kind !== "inset" || target.base !== "verified") return target;
    const written = site.form === "construct" ? (site.receiver.kind === "none" ? site.name : undefined) : site.receiver.kind === "type" ? site.receiver.typeName : undefined;
    if (written === undefined) return target;
    const head = written.split(".", 1)[0] ?? written;
    const hides = (supertype: string | null): boolean => {
      if (supertype === null) return true;
      const resolved = this.index.resolveTypeName(caller, supertype, site.at);
      if (resolved.kind !== "inset" || resolved.open === true) return true;
      const members = this.hierarchy.memberTypes(resolved.entry, head);
      return this.index.typeAt(`${resolved.entry.symbol.qualifiedName}.${head}`, caller) !== undefined || members.found.length > 0 || members.open;
    };
    return (site.anonymousSupers ?? [null]).some(hides) ? boundByDoubt("anonymousType", target) : target;
  }

  /** PHP: a declaration made at run time (see `SymbolDecl.conditional`) is not proven to be the one the call binds. The class of a member counts. */
  conditional(target: Target): Target {
    if (this.index.settings.language !== "php" || target.kind !== "inset" || target.base !== "verified") return target;
    const isConditional = (entry: SymbolEntry): boolean => entry.symbol.conditional === true || (entry.symbol.parent !== undefined && this.index.entryOf(entry.file.path, entry.symbol.parent)?.symbol.conditional === true);
    return target.found.first.some(isConditional) ? boundByDoubt("conditional", target) : target;
  }

  /**
   * The scope cap of a call through `self::`, `parent::` or `$this->`. Inside a trait these name the class that uses the trait, whose own method of the name overrides the
   * trait's (manual, Traits, Precedence; Zend `zend_add_trait_method` keeps the method the class declares), so the trait's method is proven only when the request is complete
   * and no class that uses the trait, directly or through another trait, declares a method of the name itself.
   */
  ownScope(caller: SymbolEntry, site: CallSite, target: Inset): Target {
    if (site.memberScope !== "trait" || this.index.settings.incomplete === true) return boundByScope(site, target);
    const trait = this.index.enclosingTypes(caller)[0];
    const overridden = trait === undefined || trait.symbol.trait !== true || this.usersOfTrait(trait).some((user) => this.index.membersOf(user.symbol.qualifiedName, site.name).length > 0);
    return overridden ? boundByScope(site, target) : target;
  }

  /** The classes and traits of the request that use the trait, directly or through other traits. The users of every trait are collected in one pass over the request. */
  private usersOfTrait(trait: SymbolEntry): readonly SymbolEntry[] {
    if (this.traitUsers === undefined) {
      const users = new Map<string, SymbolEntry[]>();
      for (const file of this.index.files) {
        for (const symbol of file.symbols) {
          const entry = symbol.kind === "Class" || symbol.kind === "Interface" ? this.index.entryOf(file.path, symbol.qualifiedName) : undefined;
          if (entry === undefined) continue;
          for (const used of this.hierarchy.access.usedTraits(entry)) {
            const list = users.get(entryKey(used));
            if (list === undefined) users.set(entryKey(used), [entry]);
            else list.push(entry);
          }
        }
      }
      this.traitUsers = users;
    }
    return this.traitUsers.get(entryKey(trait)) ?? [];
  }
}
