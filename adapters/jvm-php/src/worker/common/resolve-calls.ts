/**
 * The call ladder, the same for every language: which declaration a call expression reaches. A
 * target is `verified` when the request proves it (a member of the enclosing type, a statically
 * named type, an import of a declared symbol, a member inherited from the only declaration of its
 * name in a closed supertype graph), `heuristic` when it rests on a declared type or an import of
 * something outside the request, or when several declarations of the name are visible, and
 * `unresolved` (an `UnknownExternal` node named by the callee text, never an invented symbol)
 * otherwise. No type inference and no overload resolution beyond argument count is claimed.
 *
 * The search follows the visibility and receiver rules of each language (`MemberAccess`,
 * `ReceiverScope`): only a member of the receiver that the caller may reach is a candidate, and the
 * rungs below the members are tried only when no receiver has one. Overriding, sub-interface defaults,
 * abstract against concrete and trait conflicts are not modelled, so a member that the receiver type
 * does not declare itself is proven only by being the single candidate of its receiver. A member the
 * language gives a type without declaring it (an enum's `values`, a record's accessor) is a member of
 * that receiver that is not a graph node: the call binds it, so it is `unresolved`, never another declaration.
 */
import type { EdgeFact, Resolution } from "../facts.js";
import { MAX_AMBIGUITY_CANDIDATES } from "../limits.js";
import { boundedName } from "../names.js";
import type { CallSite, ImportDecl, OutlineFile } from "../types.js";
import {
  CLOSURE_REASON,
  DAMAGED_REASON,
  HIDDEN_RECEIVER_REASON,
  TRAIT_SCOPE_REASON,
  INCOMPLETE_REASON,
  MAGIC_REASON,
  DOUBT_REASONS,
  edgeFact,
  externalRef,
} from "./edge-fact.js";
import { IMPLICIT_MEMBERS, NO_MEMBERS, doubtOf, type Doubt, type Hierarchy, type MemberLookup } from "./hierarchy.js";
import { compareEntries } from "./lookup-order.js";
import { unseenFunctionImport, unseenStarImport } from "./unseen-imports.js";
import { KOTLIN_STATIC_MEMBERS, ReceiverScope, type Receiver } from "./receivers.js";
import { sameSignature } from "./overloads.js";
import { magicMethod } from "./php-magic.js";
import { judgeCall, judgeConstruct } from "./runtime-validity.js";
import { Rivals } from "./rivals.js";
import { Shadows } from "./shadows.js";
import { NO_SELECTION, entryKey, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Why a target that the search found is not proven: a `Doubt` of the lookup, or something that may bind the call first and is not a graph node. */
type Bound = Doubt | "unseen" | "extension" | "implicit" | "local" | "property" | "receiver" | "internal" | "sourceSet" | "typeName";

/** A CALLS edge together with its caller and, when the target is declared in the request, the target. */
export interface ResolvedCall {
  readonly fact: EdgeFact;
  readonly caller: SymbolEntry;
  readonly targets: readonly SymbolEntry[];
}

/** The outcome of resolving one call site. */
type Target =
  | {
      readonly kind: "inset";
      readonly found: Selection;
      readonly base: Resolution;
      readonly detail: string;
      readonly ambiguityReason?: string;
      /** The candidates an ambiguity names, when they are more than the declarations found (the other visible declarations). */
      readonly candidates?: readonly string[];
    }
  | { readonly kind: "external"; readonly name: string; readonly resolution: Resolution; readonly detail: string };

/** Bound of the memo of static member lookups; it is cleared when it is full. */
const MAX_STATIC_MEMBER_CACHE = 100_000;

const TYPED_REASON =
  "the receiver type comes from a declaration; the runtime type may differ and there is no type inference";
const NOT_FOUND = "no declaration with that name and argument count was found";

function unresolved(site: CallSite, detail: string): Target {
  return { kind: "external", name: site.text, resolution: "unresolved", detail };
}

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
const CONSTRUCTOR_ACCESS_REASON = "the constructor is private or protected and the call is made from a class scope that may not reach it, so PHP throws an Error";
const ANONYMOUS_THIS = "this or super inside an anonymous class body or an object expression is the anonymous object, which is not a declared type";
const IMPLICIT_NODE =
  "the call reaches a member that the language gives the type without a declaration (such as the values of an enum or the accessor of a record); it is not a graph node";
const MISMATCH_REASON =
  "the type declares constructors but none accepts this number of arguments; the call may reach a generated or inherited constructor";

/** The names of the declarations found, then those of the other visible declarations in canonical order, at most `MAX_AMBIGUITY_CANDIDATES`. */
function candidateNames(found: Selection, others: readonly Selection[]): string[] {
  const names = found.first.map((entry) => entry.symbol.qualifiedName);
  const seen = new Set(found.first.map(entryKey));
  const rest: SymbolEntry[] = [];
  for (const selection of others) {
    for (const entry of selection.first) {
      if (!seen.has(entryKey(entry))) {
        seen.add(entryKey(entry));
        rest.push(entry);
      }
    }
  }
  for (const entry of rest.sort(compareEntries)) names.push(entry.symbol.qualifiedName);
  return names.slice(0, MAX_AMBIGUITY_CANDIDATES);
}

/** Resolves the call sites of every outline. */
export class CallResolver {
  /** Memo of the member and function selections, by question; it is cleared when it is full. */
  private readonly selections = new Map<string, Selection>();

  private readonly shadows: Shadows;

  private readonly receivers: ReceiverScope;

  /** Applicability by type, asked once after a Kotlin call was selected (see `Rivals`). */
  private readonly rivals: Rivals;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {
    this.shadows = new Shadows(index, hierarchy);
    this.receivers = new ReceiverScope(index, hierarchy);
    this.rivals = new Rivals(index, hierarchy, this.shadows, this.receivers, {
      functions: (qualifiedName, arity, from) => this.functionsNamed(qualifiedName, arity, from),
      lookupOn: (receiver, name, arity, from) => this.lookupOn(receiver, name, arity, from),
    });
  }

  /**
   * Resolves the call sites of the request one by one (unknown callers are skipped) and hands each
   * result to `visit`; the walk ends when `visit` returns `false`, so nothing is held in memory.
   */
  resolveEach(visit: (call: ResolvedCall) => boolean): void {
    for (const file of this.index.files) {
      for (const site of file.callSites) {
        const caller = this.index.entryOf(file.path, site.caller);
        if (caller === undefined) continue;
        for (const call of this.emit(file, caller, site, this.resolve(caller, site))) {
          if (!visit(call)) return;
        }
      }
    }
  }

  private emit(file: OutlineFile, caller: SymbolEntry, site: CallSite, target: Target): ResolvedCall[] {
    const from = this.index.refOf(caller);
    const position = { file, startLine: site.line, endLine: site.endLine };
    if (target.kind === "external") {
      const fact = edgeFact("CALLS", from, externalRef(target.name), target.resolution, position, target.detail, {
        ...(target.resolution === "heuristic"
          ? { ambiguity: { candidates: [boundedName(target.name)], reason: "the target is named by an import or a declared type outside the request" } }
          : {}),
      });
      return [{ fact, caller, targets: [] }];
    }
    // `first` already holds the canonical first candidates, so one call costs the same however many
    // declarations share the name.
    const ordered = target.found.first;
    const distinct = target.found.count > 1;
    const candidates = target.candidates ?? ordered.map((entry) => entry.symbol.qualifiedName);
    // A call in a part of the file that the parser could not read proves nothing, whatever else caps it.
    const damaged = site.damaged === true;
    const resolution: Resolution = distinct || damaged ? "heuristic" : target.base;
    const ambiguityReason = damaged
      ? DAMAGED_REASON
      : distinct
        ? "more than one declaration matches the name and argument count"
        : target.ambiguityReason;
    return ordered.map((entry) => ({
      caller,
      targets: [entry],
      fact: edgeFact("CALLS", from, this.index.refOf(entry), resolution, position, target.detail, {
        ...(ambiguityReason === undefined ? {} : { ambiguity: { candidates, reason: ambiguityReason } }),
      }),
    }));
  }

  private remember(key: string, compute: () => Selection): Selection {
    const known = this.selections.get(key);
    if (known !== undefined) return known;
    const found = compute();
    if (this.selections.size >= MAX_STATIC_MEMBER_CACHE) this.selections.clear();
    this.selections.set(key, found);
    return found;
  }

  /**
   * Functions with the qualified name `qualifiedName` that a call with `arity` arguments can reach;
   * asked once per distinct question, so many calls of a name that thousands of declarations share
   * cost one scan between them.
   */
  private functionsNamed(qualifiedName: string, arity: number, from: SymbolEntry): Selection {
    // A private top-level function of Kotlin is visible in its file only, so the answer depends on the file of the caller.
    const file = this.index.settings.language === "kotlin" ? from.file.path : "";
    return this.remember(JSON.stringify(["f", qualifiedName, arity, file]), () =>
      selectFirst(this.index.lookupFunctions(qualifiedName).filter((entry) => this.index.accepts(entry.symbol, arity) && this.hierarchy.access.functionVisible(entry, from))),
    );
  }

  private resolve(caller: SymbolEntry, site: CallSite): Target {
    if (site.form === "construct") {
      if (this.index.settings.language === "kotlin" && site.receiver.kind === "none" && !site.name.includes(".")) return this.gate(caller, site, this.resolveBareConstruct(caller, site));
      const constructed = this.resolveConstruct(caller, site);
      if (constructed.kind !== "inset") return constructed;
      return site.receiver.kind === "self" || site.receiver.kind === "super" || site.relative === true ? this.boundByScope(site, constructed) : this.boundByCallerScope(site, constructed);
    }
    const resolved = this.capInternal(caller, site, this.resolveCall(caller, site));
    return site.receiver.kind === "none" ? this.gate(caller, site, resolved) : resolved;
  }

  /**
   * Kotlin applicability by type (see `Rivals`): a selection that is not the only declaration of the name the call could select is
   * `heuristic`. Another declaration that takes the argument count and has another signature is `several`; what a level cannot
   * settle (an extension, an open supertype graph, an import or a default import the request does not hold) has the reason of
   * its doubt; a request that misses files leaves the absence of a nearer or a farther declaration unproven.
   */
  private gate(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (this.index.settings.language !== "kotlin" || target.kind !== "inset" || target.base !== "verified") return target;
    const verdict = this.rivals.verdict(caller, site.name, site.arity, site.at, target.found.first);
    if (verdict.rivals.count > 0) return this.boundByDoubt("several", target, candidateNames(target.found, [verdict.rivals]));
    if (verdict.doubt !== undefined) return this.boundByDoubt(verdict.doubt, target);
    return verdict.incomplete ? this.boundByAbsence(target) : target;
  }

  /**
   * A Kotlin internal declaration is visible in its module only. When the layout of the paths does not tell
   * the module of the declaration and the caller, the declaration may be invisible, and the call then binds
   * another declaration if one exists: with none, the program could not compile, so the declaration stays
   * proven; with one, the target is only `heuristic` (see `MemberAccess.unprovenInternal`).
   */
  private capInternal(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (target.kind !== "inset" || target.base !== "verified") return target;
    const access = this.hierarchy.access;
    const doubt = access.unprovenInternal(target.found.first, caller) ? "internal" : access.unprovenSourceSet(target.found.first, caller) ? "sourceSet" : undefined;
    return doubt !== undefined && this.shadows.hasAlternative(caller, site.name, site.arity, target.found.first) ? this.boundByDoubt(doubt, target) : target;
  }

  private resolveCall(caller: SymbolEntry, site: CallSite): Target {
    switch (site.receiver.kind) {
      case "none":
        return this.resolveUnqualified(caller, site);
      case "self":
      case "super":
        if (site.memberScope === "anonymous") return unresolved(site, ANONYMOUS_THIS);
        return this.resolveOwn(caller, site, site.receiver.kind === "self");
      case "type":
        return this.resolveOnType(caller, site, site.receiver.typeName, "verified", "static call on a named type");
      case "typed":
        return this.resolveOnType(caller, site, site.receiver.typeName, "heuristic", "call on a receiver with a declared type");
      case "unknown":
        return unresolved(site, "the receiver has no declared type");
    }
  }

  private resolveOwn(caller: SymbolEntry, site: CallSite, includeSelf: boolean): Target {
    // Inside an extension function `this` is the extension receiver, not the enclosing class (Kotlin specification, Expressions, This-expressions).
    const extended = this.index.settings.language === "kotlin" ? caller.symbol.receiver : undefined;
    if (extended !== undefined && includeSelf) {
      return caller.symbol.receiverAny === true
        ? unresolved(site, "this is the receiver of an extension on a type parameter or Any, which is not a declared type")
        : this.resolveOnType(caller, site, extended, "heuristic", "call on this inside an extension function");
    }
    const owner = this.index.enclosingTypes(caller)[0];
    if (owner === undefined) return unresolved(site, "the call is not inside a type");
    const lookup = this.hierarchy.lookupMembers(owner, site.name, site.arity, includeSelf, caller);
    if (lookup.implicit === true && lookup.found.count === 0) return unresolved(site, IMPLICIT_NODE);
    if (lookup.found.count === 0) return this.magicTarget(caller, site, owner, includeSelf) ?? unresolved(site, NOT_FOUND);
    const detail = includeSelf ? "member of the enclosing type or of its supertypes" : "member of a supertype";
    const target = this.boundByDoubt(doubtOf(lookup), this.boundByScope(site, { kind: "inset", found: lookup.found, base: "verified", detail }), candidateNames(lookup.found, [lookup.visible]));
    return this.refused(caller, site, lookup.found, undefined, target);
  }

  /**
   * PHP: a call that no accessible method of the type matches is received by a magic method, found in the
   * type, its parents and its traits (PHP manual, Overloading, Method overloading). The target is that magic
   * method and the result is `heuristic`: what it does with the name is not known.
   */
  private magicTarget(caller: SymbolEntry, site: CallSite, start: SymbolEntry, includeSelf: boolean): Target | undefined {
    if (this.index.settings.language !== "php") return undefined;
    const found = magicMethod(this.index, this.hierarchy, caller, site, start, includeSelf);
    return found === undefined ? undefined : { kind: "inset", found, base: "heuristic", detail: "magic method of the type that receives calls no accessible method matches", ambiguityReason: MAGIC_REASON };
  }

  /** A target found where something else may bind the name is not proven (only `heuristic`): a lambda or an anonymous body. */
  private boundByScope(site: CallSite, target: Extract<Target, { kind: "inset" }>, scope: CallSite["memberScope"] = site.memberScope): Target {
    if (scope === undefined) return target;
    return { ...target, base: "heuristic", ambiguityReason: SCOPE_REASONS[scope] };
  }

  /**
   * A call on a named type, a typed receiver or a construct does not read the names of the enclosing type, so
   * only one thing caps it here: in PHP, a class scope that may differ from the one of the declaration that holds the
   * call (an anonymous class, a closure, a trait, whose scope is the class that uses it) when the member reached is private or
   * protected, because its access depends on that scope. A part of the file that the parser could not read caps every call
   * (see `emit`).
   */
  private boundByCallerScope(site: CallSite, target: Target): Target {
    if (target.kind !== "inset" || site.memberScope === undefined) return target;
    const scoped = this.index.settings.language === "php" && (site.memberScope === "anonymous" || site.memberScope === "closure" || site.memberScope === "trait");
    return scoped && target.found.first.some((entry) => entry.symbol.access !== undefined) ? this.boundByScope(site, target) : target;
  }

  /**
   * A target whose proof is that no closer declaration exists is not proven when the request is known
   * to miss files (only `heuristic`): the closer declaration may be in a file that was not analyzed.
   */
  private boundByAbsence(target: Target): Target {
    if (this.index.settings.incomplete !== true || target.kind !== "inset" || target.base !== "verified") return target;
    return { ...target, base: "heuristic", ambiguityReason: INCOMPLETE_REASON };
  }

  /**
   * A target that a doubt keeps from being proven is only `heuristic`, with the fixed reason of that
   * doubt: several declarations of the name are visible (`candidates` names them), a supertype outside
   * the request, or in an incomplete request one bound through a wildcard import, may declare the name,
   * a trait adaptation applies, or something that is not a graph node may bind the call first (an
   * extension function, a member every receiver inherits from Object or Any, a local declaration, a
   * property). The request being complete does not matter.
   */
  private boundByDoubt(doubt: Bound | undefined, target: Target, candidates?: readonly string[]): Target {
    if (doubt === undefined || target.kind !== "inset" || target.base !== "verified") return target;
    const reason = DOUBT_REASONS[doubt];
    return { ...target, base: "heuristic", ambiguityReason: reason, ...((doubt === "several" || doubt === "extension") && candidates !== undefined ? { candidates } : {}) };
  }

  private resolveOnType(caller: SymbolEntry, site: CallSite, typeName: string, base: Resolution, detail: string): Target {
    const type = this.index.resolveTypeName(caller, typeName, site.at);
    if (type.kind === "external") {
      return type.established
        ? { kind: "external", name: `${type.name}.${site.name}`, resolution: "heuristic", detail: "the type is imported from outside the request" }
        : unresolved(site, "the type is neither declared in the request nor imported");
    }
    const lookup = this.hierarchy.lookupMembers(type.entry, site.name, site.arity, true, caller);
    if (lookup.implicit === true && lookup.found.count === 0) return unresolved(site, IMPLICIT_NODE);
    if (lookup.found.count === 0) {
      return this.magicTarget(caller, site, type.entry, true) ?? unresolved(site, NOT_FOUND);
    }
    const target: Target = {
      kind: "inset",
      found: lookup.found,
      base,
      detail,
      ...(base === "heuristic" ? { ambiguityReason: TYPED_REASON } : {}),
    };
    const chained = this.boundByCallerScope(site, this.boundByDoubt(doubtOf(lookup), target, candidateNames(lookup.found, [lookup.visible])));
    const named = type.byWildcard === true ? this.boundByAbsence(chained) : chained;
    return this.refused(caller, site, lookup.found, type.entry, type.open === true ? this.boundByDoubt("typeName", named) : named);
  }

  /** A call that PHP refuses at run time binds no declaration (see `judgeCall`): `unresolved`, or only `heuristic` where a supertype outside the request may settle it. */
  private refused(caller: SymbolEntry, site: CallSite, found: Selection, named: SymbolEntry | undefined, target: Target): Target {
    const verdict = judgeCall(this.index, this.hierarchy, caller, site, found.first, named);
    if (verdict === undefined) return target;
    return verdict.kind === "rejected" ? unresolved(site, verdict.reason) : this.boundByDoubt("open", target);
  }

  /**
   * Kotlin `Name(...)` without a receiver is a call of a callable named `Name` or of a constructor, and the names of the
   * enclosing scopes bind it like any other call (Kotlin specification, Overload resolution, Call without an explicit
   * receiver): a local callable first (step 1), then the members of the implicit receivers (step 2), then the top-level
   * callables and the constructors of classifiers (step 3). A member of a receiver is therefore the call that binds, and
   * the constructor is proven only where nothing of those can: a local declaration, a function or import of the name that
   * competes at the top level, an extension or a property of the name (reached through `invoke`) and a scope that may bind
   * the name instead of the enclosing type cap it.
   */
  private resolveBareConstruct(caller: SymbolEntry, site: CallSite): Target {
    const asCall: CallSite = { ...site, form: "call" };
    const { list: receivers, opaque } = this.receivers.of(caller);
    const constructed = this.resolveConstruct(caller, site);
    // A local class is a local classifier: its constructor is a local callable, which binds before every receiver (step 1), so only a local callable of the same name, or a part of the file that was not read, can cap it.
    if (constructed.kind === "inset" && constructed.found.first.some((entry) => entry.symbol.local === true)) {
      const bound = this.boundByCallerScope(site, constructed);
      return site.local === true ? this.boundByDoubt("local", bound) : bound;
    }
    if (site.local !== true && receivers.some((receiver) => this.lookupOn(receiver, asCall.name, asCall.arity, caller).found.count > 0)) return this.resolveUnqualified(caller, asCall);
    if (constructed.kind !== "inset") return constructed;
    let target = this.boundByScope(site, constructed);
    if (site.local === true) return this.boundByDoubt("local", target);
    // The constructor is a candidate of step 3 only because no receiver has a member of the name: that proof is missing when a supertype is outside the request, or the request misses files that may declare a member or an extension on a receiver.
    if (receivers.some((receiver) => this.hierarchy.hasOpenChain(receiver.type))) target = this.boundByDoubt("open", target);
    if (receivers.length > 0) target = this.boundByAbsence(target);
    const rival = this.topLevelRival(caller, asCall);
    if (rival !== undefined) target = this.boundByDoubt(rival === "unseen" ? "unseen" : "several", target, candidateNames(constructed.found, [rival === "unseen" ? NO_SELECTION : rival]));
    const binding = receivers.length === 0 ? undefined : this.shadows.nearerBinding(caller, site.name, site.arity, receivers.map((receiver) => receiver.type));
    target = this.boundByDoubt(binding?.kind, target, candidateNames(constructed.found, [binding?.candidates ?? NO_SELECTION]));
    if (opaque) target = this.boundByDoubt("receiver", target);
    return this.shadows.propertyBinds(caller, site.name, receivers, receivers.length - 1) ? this.boundByDoubt("property", target) : target;
  }

  /**
   * The functions that compete with the constructor of a class at the level of the package (Kotlin specification,
   * Overload resolution, Call without an explicit receiver, step 3): a function of the name that an explicit import brings
   * in or that the package declares, or `unseen` when an explicit import names something the request does not declare, which
   * may be a function. An explicit import of a class of the request is the class itself, not a rival. Star imports come after the
   * classes of the package and are not rivals.
   */
  private topLevelRival(caller: SymbolEntry, site: CallSite): Selection | "unseen" | undefined {
    const scope = this.index.scopeOf(caller.file.path, caller.symbol.block, site.at);
    for (const decl of scope.callables.get(this.index.foldName(site.name)) ?? []) {
      const found = this.functionsNamed(decl.target, site.arity, caller);
      if (found.count > 0) return found;
      if (this.index.lookupTypes(decl.target).length === 0) return "unseen";
    }
    const sameNamespace = this.functionsNamed(this.index.join(this.index.namespaceOf(caller), site.name), site.arity, caller);
    return sameNamespace.count > 0 ? sameNamespace : undefined;
  }

  private resolveConstruct(caller: SymbolEntry, site: CallSite): Target {
    let type: SymbolEntry | undefined;
    let byWildcard = false;
    let maybeHidden = false;
    if (site.receiver.kind === "self" || site.receiver.kind === "super") {
      const owner = this.index.enclosingTypes(caller)[0];
      if (owner !== undefined) {
        type = site.receiver.kind === "self" ? owner : this.hierarchy.levels(owner, false)[0]?.find((entry) => entry.symbol.kind === "Class");
      }
      if (type === undefined) return unresolved(site, "the constructor owner is not declared in the request");
    } else {
      const resolved = this.index.resolveTypeName(caller, site.name, site.at);
      if (resolved.kind === "external") {
        return resolved.established
          ? { kind: "external", name: resolved.name, resolution: "heuristic", detail: "the type is imported from outside the request" }
          : unresolved(site, "the type is neither declared in the request nor imported");
      }
      type = resolved.entry;
      byWildcard = resolved.byWildcard === true;
      maybeHidden = resolved.open === true;
      const refusal = judgeConstruct(this.index, site, type);
      if (refusal !== undefined) return unresolved(site, refusal);
    }
    // Where the class scope of the call is not the one of the declaration that holds it, the caller says nothing about access: the scope cap decides.
    const unscoped = site.memberScope === "anonymous" || site.memberScope === "closure" || site.memberScope === "trait";
    const constructors = this.hierarchy.findConstructors(type, site.arity, unscoped ? undefined : caller);
    if (constructors.unreachable === true) return unresolved(site, CONSTRUCTOR_ACCESS_REASON);
    const inherited = this.index.settings.inheritedConstructors === true;
    const capped = (target: Target): Target => {
      const absent = byWildcard ? this.boundByAbsence(target) : target;
      return maybeHidden ? this.boundByDoubt("typeName", absent) : absent;
    };
    if (constructors.matching.count > 0) {
      const found = constructors.matching;
      const target: Target = { kind: "inset", found, base: "verified", detail: "constructor of the named type" };
      return capped(this.boundByDoubt(inherited ? doubtOf(constructors.reach) : undefined, target, candidateNames(found, [constructors.reach.visible])));
    }
    const typeOnly = selectFirst([type]);
    if (constructors.declared) {
      return { kind: "inset", found: typeOnly, base: "heuristic", detail: "the named type declares constructors, none matches the argument count", ambiguityReason: MISMATCH_REASON };
    }
    return capped(
      this.boundByDoubt(inherited && this.hierarchy.hasOpenChain(type) ? "open" : undefined, {
        kind: "inset",
        found: typeOnly,
        base: "verified",
        detail: inherited
          ? "the named type and its supertypes in the request declare no constructor"
          : "the named type declares no constructor, so the call reaches its implicit constructor",
      }),
    );
  }

  /**
   * The member that the first receiver with one reaches. Receivers are tried in order and each one wins
   * over every farther receiver and over every rung below the members, so only the declarations of that
   * receiver compete: a member the receiver type declares itself keeps its level, unless a nearer
   * receiver has an open supertype graph, or its own graph is open and the call has an argument (an
   * outside supertype may declare an overload that the argument types select, see `Hierarchy.ownReach`); any other member (an inherited one) is proven only when it is
   * the single candidate of the receiver's supertype graph and that graph is closed. A member of a
   * farther receiver is also capped while something that is not in the lookup may bind first on a nearer
   * receiver (see `Shadows.nearerBinding`).
   */
  private resolveMember(caller: SymbolEntry, site: CallSite, receivers: readonly Receiver[], lookups: readonly MemberLookup[], at: number): Target {
    const receiver = receivers[at] as Receiver;
    const lookup = lookups[at] as MemberLookup;
    const scoped = this.boundByScope(
      site,
      {
        kind: "inset",
        found: lookup.found,
        base: "verified",
        detail:
          receiver.kind === "type"
            ? at === 0
              ? "member of the enclosing type or of its supertypes"
              : "member of an outer type"
            : "member of the companion object of an enclosing type or of its supertypes",
      },
      site.memberScope ?? receiver.gap,
    );
    const nearer = receivers.slice(0, at);
    const nearerOpen = nearer.some((one) => this.hierarchy.hasOpenChain(one.type));
    const doubt: Bound | undefined = lookup.implicit === true
      ? "implicitDeclaration"
      : lookup.own
      ? nearerOpen
        ? "open"
        : undefined
      : lookup.visible.count > 1
        ? "several"
        : nearerOpen || lookup.open
          ? "open"
          : lookup.adapted
            ? "adapted"
            : undefined;
    const binding = at === 0 ? undefined : this.shadows.nearerBinding(caller, site.name, site.arity, nearer.map((one) => one.type));
    const candidates = candidateNames(lookup.found, [lookup.visible, binding?.candidates ?? NO_SELECTION]);
    const proven = this.boundByDoubt(binding?.kind, this.boundByDoubt(doubt, scoped, candidates), candidates);
    // A farther receiver wins only when no extension on a nearer one exists (Kotlin specification, Overload
    // resolution): in an incomplete request such an extension may be declared in a file that was not analyzed.
    return at > 0 && this.index.settings.language === "kotlin" ? this.boundByAbsence(proven) : proven;
  }

  private resolveUnqualified(caller: SymbolEntry, site: CallSite): Target {
    const { list: receivers, opaque, gap } = this.receivers.of(caller);
    const lookups = receivers.map((receiver) => this.lookupOn(receiver, site.name, site.arity, caller));
    const at = lookups.findIndex((lookup) => lookup.found.count > 0 || lookup.implicit === true);
    let target: Target;
    if (at >= 0 && (lookups[at] as MemberLookup).implicit === true && (lookups[at] as MemberLookup).found.count === 0) target = unresolved(site, IMPLICIT_NODE);
    else target = at >= 0 ? this.resolveMember(caller, site, receivers, lookups, at) : this.pastReceivers(caller, site.memberScope === undefined && gap !== undefined ? { ...site, memberScope: gap } : site, receivers);
    if (site.local === true) return this.boundByDoubt("local", target);
    if (opaque) target = this.boundByDoubt("receiver", target);
    return this.shadows.propertyBinds(caller, site.name, receivers, at >= 0 ? at : receivers.length - 1) ? this.boundByDoubt("property", target) : target;
  }

  /** What a receiver has under the name of the call: its accessible members, or, for a type whose instance is not available (Kotlin), its static scope. */
  private lookupOn(receiver: Receiver, name: string, arity: number, caller: SymbolEntry): MemberLookup {
    if (receiver.kind !== "static") return this.hierarchy.lookupMembers(receiver.type, name, arity, true, caller);
    return KOTLIN_STATIC_MEMBERS.has(name) && this.index.hasImplicitMember(receiver.type, name) ? IMPLICIT_MEMBERS : NO_MEMBERS;
  }

  /**
   * The rungs below the members. In Kotlin they come after the extensions of every implicit receiver
   * (Kotlin specification, Overload resolution, Call without an explicit receiver: a callable of an
   * implicit receiver, member or extension, beats a top-level non-extension function), so a result is
   * not proven while an extension of the name and arity may apply to one of the receivers (see
   * `Shadows.nearerBinding`), and, in an incomplete request, while an extension may be declared in a file
   * that was not analyzed.
   */
  private pastReceivers(caller: SymbolEntry, site: CallSite, receivers: readonly Receiver[]): Target {
    const target = this.resolveByRung(caller, site, receivers);
    if (receivers.length === 0 || this.index.settings.language !== "kotlin") return target;
    const binding = this.shadows.nearerBinding(
      caller,
      site.name,
      site.arity,
      receivers.map((receiver) => receiver.type),
    );
    const shadowed = binding === undefined || target.kind !== "inset" ? target : this.boundByDoubt(binding.kind, target, candidateNames(target.found, [binding.candidates]));
    return this.boundByAbsence(shadowed);
  }

  /** The rungs below the members: explicit and static imports, the namespace of the caller, wildcard imports and the global namespace. Reached only when no receiver has an accessible member of the name. */
  private resolveByRung(caller: SymbolEntry, site: CallSite, receivers: readonly Receiver[]): Target {
    // Every rung below is reached only because no enclosing type has the member; that proof is missing when a supertype is unknown.
    const open = receivers.some((receiver) => this.hierarchy.hasOpenChain(receiver.type));
    const scope = this.index.scopeOf(caller.file.path, caller.symbol.block, site.at);
    let externalImport: Target | undefined;
    const explicit = scope.callables.get(this.index.foldName(site.name)) ?? [];
    for (const decl of explicit) {
      const found = this.functionsNamed(decl.target, site.arity, caller);
      if (found.count > 0) {
        const unseen = explicit.some((other) => other !== decl && unseenFunctionImport(this.index, other));
        return this.boundByDoubt(open ? "open" : unseen ? "unseen" : undefined, this.boundByScope(site, { kind: "inset", found, base: "verified", detail: "imported function" }));
      }
      externalImport ??= { kind: "external", name: decl.target, resolution: "heuristic", detail: "the function is imported from outside the request" };
    }
    const singles = scope.staticMembers.get(site.name) ?? [];
    const imported = singles.length === 0 ? undefined : this.staticSupply(caller, site, singles);
    if (imported !== undefined && imported.found.count > 0 && !imported.implicit) {
      const target: Target = { kind: "inset", found: imported.found, base: "verified", detail: "statically imported member" };
      const competing = this.onDemandRivals(caller, site, imported.found, scope.staticWildcards);
      return this.boundByDoubt(imported.doubt ?? competing.doubt ?? (open ? "open" : undefined), this.boundByScope(site, target), candidateNames(imported.found, [competing.found]));
    }
    const single = singles[0];
    if (single !== undefined) {
      externalImport ??= { kind: "external", name: `${single.target}.${single.member ?? site.name}`, resolution: "heuristic", detail: "the member is statically imported from outside the request" };
    }
    if (externalImport !== undefined) return externalImport;
    // From here on a target is the nearest one only if no file that was not analyzed declares the name nearer.
    const sameNamespace = this.functionsNamed(this.index.join(this.index.namespaceOf(caller), site.name), site.arity, caller);
    if (sameNamespace.count > 0) {
      return this.boundByDoubt(open ? "open" : undefined, this.boundByScope(site, { kind: "inset", found: sameNamespace, base: "verified", detail: "function of the same namespace" }));
    }
    for (const decl of scope.wildcards) {
      const found = this.functionsNamed(this.index.join(decl.target, site.name), site.arity, caller);
      if (found.count > 0) {
        const unseen = scope.wildcards.some((other) => other !== decl && unseenStarImport(this.index, other));
        return this.bound(open, site, { kind: "inset", found, base: "verified", detail: "function of a wildcard import" }, unseen);
      }
    }
    const onDemand = scope.staticWildcards.length === 0 ? undefined : this.staticSupply(caller, site, scope.staticWildcards);
    if (onDemand?.implicit === true) return unresolved(site, IMPLICIT_NODE);
    if (onDemand !== undefined && onDemand.found.count > 0) {
      const target: Target = { kind: "inset", found: onDemand.found, base: "verified", detail: "member of a static wildcard import" };
      return this.boundByAbsence(this.boundByDoubt(onDemand.doubt ?? (open ? "open" : undefined), this.boundByScope(site, target), candidateNames(onDemand.found, [])));
    }
    if (this.index.settings.globalFunctionFallback) {
      const global = this.functionsNamed(site.name, site.arity, caller);
      if (global.count > 0) return this.bound(open, site, { kind: "inset", found: global, base: "verified", detail: "function of the global namespace" });
    }
    return unresolved(site, NOT_FOUND);
  }

  /**
   * What the on-demand static imports supply under the name of the call that a single static import already supplies: a
   * single-static-import shadows only the on-demand methods of the same signature (JLS 6.4.1), so every other one takes part in the
   * choice by argument types (JLS 15.12.2.1). The members an on-demand import brings in are all the accessible static members of
   * the type, the inherited ones included (JLS 7.5.4), so the rivals are every visible declaration of the name that has another
   * signature, not only the ones the lookup found first. A rival is `several`; any other doubt of the supply (an open supertype
   * graph, a type outside the request, an adaptation) reaches the result as it is, because an unseen member may have any signature.
   */
  private onDemandRivals(caller: SymbolEntry, site: CallSite, imported: Selection, wildcards: readonly ImportDecl[]): { readonly found: Selection; readonly doubt: Bound | undefined } {
    if (wildcards.length === 0) return { found: NO_SELECTION, doubt: undefined };
    const supply = this.staticSupply(caller, site, wildcards);
    const rivals = [...supply.found.first, ...supply.visible].filter((entry) => !imported.first.some((own) => sameSignature(this.index, own, entry)));
    if (rivals.length > 0) return { found: selectFirst(rivals), doubt: "several" };
    return { found: NO_SELECTION, doubt: supply.doubts.find((doubt) => doubt !== "several") };
  }

  /**
   * The members that static imports bring in (JLS 7.5.3, 7.5.4): the accessible static members of the imported
   * type, the ones it inherits included, that the caller may reach (JLS 6.6). `found` joins what every import
   * supplies, so two imports that both supply a member of the name and argument count leave several
   * declarations, which no import proves. `implicit` is true when an imported type has a member of the name
   * that it does not declare (an enum's `values`); `doubt` is the first reason a supplied member is not proven,
   * `doubts` every one, and `visible` the declarations of the name in the supertype graph of each imported type.
   */
  private staticSupply(
    caller: SymbolEntry,
    site: CallSite,
    decls: readonly ImportDecl[],
  ): { readonly found: Selection; readonly doubt: Bound | undefined; readonly doubts: readonly Bound[]; readonly visible: readonly SymbolEntry[]; readonly implicit: boolean } {
    const entries: SymbolEntry[] = [];
    const visible: SymbolEntry[] = [];
    const doubts: Bound[] = [];
    let doubt: Bound | undefined;
    let unseen = false;
    let implicit = false;
    for (const decl of decls) {
      const type = this.index.lookupTypes(decl.target)[0];
      if (type === undefined) {
        unseen = true;
        continue;
      }
      const name = decl.member === undefined || decl.member === "*" ? site.name : decl.member;
      const lookup = this.hierarchy.lookupMembers(type, name, site.arity, true, caller, true);
      implicit ||= lookup.implicit === true && lookup.found.count === 0;
      // An imported type with a supertype outside the request that declares nothing of the name itself may still take it from that supertype.
      unseen ||= lookup.found.count === 0 && this.hierarchy.hasOpenChain(type);
      entries.push(...lookup.found.first);
      visible.push(...lookup.visible.first);
      const own = doubtOf(lookup);
      if (own !== undefined) doubts.push(own);
      doubt ??= own;
    }
    if (unseen) doubts.push("unseen");
    return { found: selectFirst(entries), doubt: unseen ? (doubt ?? "unseen") : doubt, doubts, visible, implicit };
  }

  /** A target that rests on the absence of a nearer declaration: capped in a lambda or an anonymous body, below an open supertype chain, and in an incomplete request. */
  private bound(open: boolean, site: CallSite, target: Extract<Target, { kind: "inset" }>, unseen = false): Target {
    return this.boundByAbsence(this.boundByDoubt(open ? "open" : unseen ? "unseen" : undefined, this.boundByScope(site, target)));
  }
}
