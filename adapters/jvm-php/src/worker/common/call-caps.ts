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
import { TraitUsers } from "./trait-users.js";
import { FieldDoubts } from "./field-doubts.js";
import { entryKey, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Why a target that the search found is not proven: a `Doubt` of the lookup, or something that may bind the call first and is not a graph node. */
export type Bound = Doubt | "unseen" | "extension" | "implicit" | "local" | "localExtension" | "valueReceiver" | "callShape" | "anonymousType" | "invoke" | "conditional" | "property" | "receiver" | "internal" | "sourceSet" | "typeName" | "classifier" | "thisObject" | "fieldReceiver";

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
      /** PHP: the class that the call names (`Name::m()`, `new Name`), whose declaration the call depends on even when the member is declared in a supertype. */
      readonly named?: SymbolEntry;
      /** PHP: true when `named` is the class of the code itself (`self::`, `parent::`, `$this->`): only the types above it are on the way of the call. */
      readonly own?: true;
      /** Kotlin: true when the call is `Name(args)` of a class that declares no constructor taking arguments, so it may be an invoke operator or another callable. */
      readonly viaInvoke?: true;
    }
  | { readonly kind: "external"; readonly name: string; readonly resolution: Resolution; readonly detail: string; readonly ambiguityReason?: string };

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

/** Most answers of `pathIsConditional` that are kept; the memo is dropped when it is full, which only costs the walks again. */
const MAX_PATH_ANSWERS = 100_000;

/** The caps that read the symbol index and the hierarchy. */
export class ScopeCaps {
  private readonly traitUsers: TraitUsers;
  private readonly fields: FieldDoubts;
  /** The answers of `pathIsConditional` by the class the call names, the classes that declare what it found and whether the code itself is that class. */
  private readonly paths = new Map<string, boolean>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {
    this.traitUsers = new TraitUsers(index, hierarchy);
    this.fields = new FieldDoubts(index, hierarchy);
  }

  /** Java: a call on a name written like a type is not proven when a field of that name may be in scope, which obscures the type (JLS 6.4.2; see `FieldDoubts`). */
  fieldReceiver(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (site.receiver.kind !== "type" || target.kind !== "inset" || target.base !== "verified") return target;
    return this.fields.mayBeField(caller, site, site.receiver.typeName) ? boundByDoubt("fieldReceiver", target) : target;
  }

  /**
   * Java: a type name written in the body of an anonymous class (`new K()`, `K.f()`) is read in the scope of the anonymous class, where the member types of its
   * supertypes hide a type of the package or an imported one (JLS 15.9.5, 8.5, 6.4.1). It is proven only when every anonymous class around the call passes the
   * checks of `AnonymousScope`: its supertype, written where its creation stands, is a closed type of the request that nothing else in the file is named like, and it
   * has no member type of the name, declared or inherited. An anonymous class whose supertype is not written (a qualified creation, an enum constant body) hides every name.
   */
  anonymousSupers(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (this.index.settings.language !== "java" || site.memberScope !== "anonymous" || target.kind !== "inset" || target.base !== "verified") return target;
    const written = site.form === "construct" ? (site.receiver.kind === "none" ? site.name : undefined) : site.receiver.kind === "type" ? site.receiver.typeName : undefined;
    if (written === undefined) return target;
    const head = written.split(".", 1)[0] ?? written;
    const holder = this.index.holderOf(caller);
    const types = holder === undefined ? undefined : this.index.anonymous.bodyTypes(holder, site.anonymousSupers ?? [null]);
    const capped = types === undefined || types.length === 0 || types.some((type) => type === undefined || this.index.anonymous.declaresMemberType(type, head, caller));
    return capped ? boundByDoubt("anonymousType", target) : target;
  }

  /**
   * PHP: a declaration made at run time (see `SymbolDecl.conditional`) is not proven to be the one the call binds, and nothing that lies on its way is either:
   * the member found, the class that declares it, the class the call names, and every type between them (a guarded `class C extends P` makes `new C()` reach the
   * constructor of `P` only when no other `C` exists).
   */
  conditional(target: Target): Target {
    if (this.index.settings.language !== "php" || target.kind !== "inset" || target.base !== "verified") return target;
    const isConditional = (entry: SymbolEntry): boolean => entry.symbol.conditional === true;
    const declaring = (entry: SymbolEntry): SymbolEntry | undefined => (entry.symbol.parent === undefined ? undefined : this.index.entryOf(entry.file.path, entry.symbol.parent));
    if (target.found.first.some((entry) => isConditional(entry) || (declaring(entry) !== undefined && isConditional(declaring(entry) as SymbolEntry)))) return boundByDoubt("conditional", target);
    return target.named !== undefined && this.pathIsConditional(target.named, target.found.first.map((entry) => declaring(entry) ?? entry), isConditional, target.own === true) ? boundByDoubt("conditional", target) : target;
  }

  /**
   * True when a type from the named class up to the level of the first declaring class (all the classes of those levels, the parents and the traits) is conditional.
   * The class of the code itself (`own`) is the code that runs, so only the types above it count: a guarded `class P` that the class extends may be another `P`.
   * The answer depends on the class, the declaring classes and `own`, never on the call, so it is kept for the question and the first walk pays for the types of the levels it reads
   * from the work budget; a walk that the budget cannot pay answers yes (the call is capped). Time: the types of the levels once for each question; memory: at most `MAX_PATH_ANSWERS` answers.
   */
  private pathIsConditional(named: SymbolEntry, declaring: readonly SymbolEntry[], isConditional: (entry: SymbolEntry) => boolean, own: boolean): boolean {
    const key = `${entryKey(named)}\u0000${own ? "o" : "i"}\u0000${declaring.map(entryKey).join("\u0000")}`;
    const known = this.paths.get(key);
    if (known !== undefined) return known;
    const answer = this.walkPath(named, declaring, isConditional, own);
    if (this.paths.size >= MAX_PATH_ANSWERS) this.paths.clear();
    this.paths.set(key, answer);
    return answer;
  }

  private walkPath(named: SymbolEntry, declaring: readonly SymbolEntry[], isConditional: (entry: SymbolEntry) => boolean, own: boolean): boolean {
    const keys = new Set(declaring.map(entryKey));
    let first = true;
    for (const level of this.hierarchy.levels(named, true)) {
      if (!this.index.budget.charge(level.length + 1)) return true;
      if (!(own && first) && level.some(isConditional)) return true;
      if (level.some((entry) => keys.has(entryKey(entry)))) return false;
      first = false;
    }
    return true;
  }

  /**
   * The scope cap of a call through `self::`, `parent::` or `$this->`. Inside a trait these name the class that uses the trait, whose own method of the name overrides the
   * trait's, so the trait's method is proven only when the request is complete and `TraitUsers` proves that every class that uses it runs that method.
   */
  ownScope(caller: SymbolEntry, site: CallSite, target: Inset): Target {
    if (site.memberScope !== "trait" || this.index.settings.incomplete === true) return boundByScope(site, target);
    const trait = this.index.enclosingTypes(caller)[0];
    return trait !== undefined && trait.symbol.trait === true && this.traitUsers.runs(trait, site.name, target.found.first) ? target : boundByScope(site, target);
  }
}
