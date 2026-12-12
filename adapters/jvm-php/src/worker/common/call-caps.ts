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
export type Bound = Doubt | "unseen" | "extension" | "implicit" | "local" | "localExtension" | "valueReceiver" | "callShape" | "anonymousType" | "invoke" | "conditional" | "property" | "receiver" | "internal" | "sourceSet" | "typeName" | "classifier" | "thisObject" | "fieldReceiver" | "virtualDispatch";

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
  return { ...target, base: "heuristic", ambiguityReason: reason, ...((doubt === "several" || doubt === "extension" || doubt === "virtualDispatch") && candidates !== undefined ? { candidates } : {}) };
}

/** Most answers of `pathIsConditional` that are kept; the memo is dropped when it is full, which only costs the walks again. */
const MAX_PATH_ANSWERS = 100_000;

/** The caps that read the symbol index and the hierarchy. */
export class ScopeCaps {
  private readonly traitUsers: TraitUsers;
  private readonly fields: FieldDoubts;
  /** The answers of `pathIsConditional` by the class the call names, the classes that declare what it found and whether the code itself is that class. */
  private readonly paths = new Map<string, boolean>();
  private readonly repeated = new Map<string, ReadonlyMap<string, readonly SymbolEntry["symbol"][]>>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {
    this.traitUsers = new TraitUsers(index, hierarchy);
    this.fields = new FieldDoubts(index, hierarchy);
  }

  /** Java: a call on a name written like a type is not proven when a field of that name may be in scope, which obscures the type (JLS 6.4.2; see `FieldDoubts`). */
  fieldReceiver(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (this.index.settings.language === "php") return this.ownDeclaration(caller, site, this.ownName(caller, site, target));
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
   * constructor of `P` only when no other `C` exists). A class that declares no constructor gives `new C()` the constructor of the first ancestor that has one, and of
   * none when no ancestor in the request has one: another copy of a conditional ancestor may have one, so every ancestor counts then (the target is the class itself).
   * The class of the code itself (`own`: `self::`, `$this->`, `new self`, a call by the name of the class inside its own body) is the declaration that is running, so it is
   * not capped by being conditional: only the types above it count.
   */
  conditional(target: Target): Target {
    if (this.index.settings.language !== "php" || target.kind !== "inset" || target.base !== "verified") return target;
    const isConditional = (entry: SymbolEntry): boolean => entry.symbol.conditional === true;
    const declaring = (entry: SymbolEntry): SymbolEntry | undefined => (entry.symbol.parent === undefined ? undefined : this.index.entryOf(entry.file.path, entry.symbol.parent));
    const own = target.own === true && target.named !== undefined ? entryKey(target.named) : undefined;
    const counts = (entry: SymbolEntry): boolean => isConditional(entry) && entryKey(entry) !== own;
    if (target.found.first.some((entry) => counts(entry) || (declaring(entry) !== undefined && counts(declaring(entry) as SymbolEntry)))) return boundByDoubt("conditional", target);
    if (target.named === undefined) return target;
    // No constructor is declared in the request: the call reaches the implicit one, or the one of an ancestor that another copy of a conditional ancestor may declare.
    const noMember = target.found.first.every((entry) => entry.symbol.kind === "Class" || entry.symbol.kind === "Interface");
    const capped = noMember ? this.anyAncestorConditional(target.named, isConditional, target.own === true) : this.pathIsConditional(target.named, target.found.first.map((entry) => declaring(entry) ?? entry), isConditional, target.own === true);
    return capped ? boundByDoubt("conditional", target) : target;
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
   * PHP: true when the handler of a route that `named` (the class of the route) gets from `declaring` (the class or the trait that declares the method) may be another declaration than the
   * one the request shows: a class or a trait from `named` up to `declaring`, `named` itself included, is conditional (see `pathIsConditional`). The router makes the class by its name when
   * the route runs, so the method that runs is the one of the declaration that was made first. Other languages answer no.
   */
  handlerPathIsConditional(named: SymbolEntry, declaring: SymbolEntry): boolean {
    if (this.index.settings.language !== "php") return false;
    return this.pathIsConditional(named, [declaring], (entry) => entry.symbol.conditional === true, false);
  }

  /**
   * True when a class or a trait among the ancestors of `named` (every level, not only the ones up to a declaration) is conditional: a constructor that the request does not show
   * may come from another copy of it. A type that is an interface has no body to run, so it does not count. The class of the code itself (`own`) is not capped by being conditional.
   * The answer is kept like the one of `pathIsConditional`; a walk that the budget cannot pay answers yes.
   */
  private anyAncestorConditional(named: SymbolEntry, isConditional: (entry: SymbolEntry) => boolean, own: boolean): boolean {
    const key = `${entryKey(named)}\u0000${own ? "o" : "i"}\u0000*`;
    const known = this.paths.get(key);
    if (known !== undefined) return known;
    let answer = false;
    let first = true;
    for (const level of this.hierarchy.levels(named, true)) {
      if (!this.index.budget.charge(level.length + 1)) {
        answer = true;
        break;
      }
      if (!(own && first) && level.some((entry) => isConditional(entry) && (entry.symbol.kind === "Class" || entry.symbol.trait === true))) {
        answer = true;
        break;
      }
      first = false;
    }
    if (this.paths.size >= MAX_PATH_ANSWERS) this.paths.clear();
    this.paths.set(key, answer);
    return answer;
  }

  /**
   * PHP: a call by the name of the class that holds the code (`Acme_Logger::make()`, `new Acme_Logger`, `new self`) names the class of the code itself: the code runs only when this
   * declaration was made, and then no other declaration of the name exists (php-src 8.3 `zend_do_link_class`: a name that is in use is a fatal error, so a guard is the only way to a
   * second copy). Such a call is read as `own`, like `self::`. It runs just before `conditional`.
   */
  private ownName(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (this.index.settings.language !== "php" || target.kind !== "inset" || target.base !== "verified" || target.own === true || target.named === undefined) return target;
    if (site.receiver.kind !== "type" && site.form !== "construct") return target;
    const holder = this.index.enclosingTypes(caller)[0];
    return holder !== undefined && entryKey(holder) === entryKey(target.named) ? { ...target, own: true } : target;
  }

  /**
   * PHP: the exemption of the code of a class from the doubt of its own declaration (`own`) is made for a class that has one declaration. A class that a file declares twice (`if`/`else` on
   * `PHP_VERSION_ID` or `method_exists`) has one declaration that runs (php-src 8.3 `zend_do_link_class`: a name in use is a fatal error, so the other declaration is never made), and the
   * graph names the members of both the same way: a call from a member of one declaration to a member that only the other declaration has is not what `$this->`, `self::` or the class's own
   * name reaches there, and an edge between two names that holds for one declaration only is not an edge of the request. So a member of the class that the search found keeps the exemption
   * only when every declaration of the name in the file declares a member of that name that takes the call; otherwise the call is capped as a call into a conditional declaration is. A member
   * that a supertype supplies is not looked at here: the usual caps of the path to it apply.
   */
  private ownDeclaration(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (target.kind !== "inset" || target.base !== "verified" || target.own !== true || target.named === undefined) return target;
    const owner = target.named.symbol.qualifiedName.toLowerCase();
    for (const entry of target.found.first) {
      const parent = entry.symbol.parent;
      if (entry.symbol.kind === "Class" || entry.symbol.kind === "Interface" || parent === undefined || parent.toLowerCase() !== owner || entry.file.path !== caller.file.path) continue;
      if (!this.everyDeclarationHas(caller.file, owner, parent, entry.symbol.name, site.arity)) return boundByDoubt("conditional", target);
    }
    return target;
  }

  /**
   * The classes and interfaces that `file` declares more than once, by lower-cased qualified name: one pass over the symbols of the file, paid from the work budget and kept for the file
   * (at most `MAX_PATH_ANSWERS` files). A file that the budget cannot pay for answers `undefined`: the caller then caps the call.
   */
  private repeatedIn(file: SymbolEntry["file"]): ReadonlyMap<string, readonly SymbolEntry["symbol"][]> | undefined {
    const known = this.repeated.get(file.path);
    if (known !== undefined) return known;
    if (!this.index.budget.charge(file.symbols.length + 1)) return undefined;
    const byName = new Map<string, SymbolEntry["symbol"][]>();
    for (const symbol of file.symbols) {
      if (symbol.kind !== "Class" && symbol.kind !== "Interface") continue;
      const key = symbol.qualifiedName.toLowerCase();
      const list = byName.get(key);
      if (list === undefined) byName.set(key, [symbol]);
      else list.push(symbol);
    }
    const answer = new Map([...byName].filter(([, list]) => list.length > 1));
    if (this.repeated.size >= MAX_PATH_ANSWERS) this.repeated.clear();
    this.repeated.set(file.path, answer);
    return answer;
  }

  /**
   * True when every declaration of the class `owner` in `file` (one when it has no copy) holds a member called `name` that takes `arity` arguments. The members are read only for a class
   * that the file declares more than once, so a file without a copy costs one lookup.
   */
  private everyDeclarationHas(file: SymbolEntry["file"], owner: string, parent: string, name: string, arity: CallSite["arity"]): boolean {
    const repeated = this.repeatedIn(file);
    if (repeated === undefined) return false;
    const declarations = repeated.get(owner);
    if (declarations === undefined) return true;
    const key = `${file.path}\u0000${owner}\u0000${name}\u0000${String(arity)}\u0000d`;
    const known = this.paths.get(key);
    if (known !== undefined) return known;
    const members = this.index.membersOf(parent, name).filter((member) => member.file.path === file.path && this.index.accepts(member.symbol, arity));
    const answer = declarations.every((declaration) => members.some((member) => member.symbol.span.startLine >= declaration.span.startLine && member.symbol.span.endLine <= declaration.span.endLine));
    if (this.paths.size >= MAX_PATH_ANSWERS) this.paths.clear();
    this.paths.set(key, answer);
    return answer;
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
