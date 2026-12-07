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
 * `implicitReceivers`): only a member of the receiver that the caller may reach is a candidate, and the
 * rungs below the members are tried only when no receiver has one. Overriding, sub-interface defaults,
 * abstract against concrete and trait conflicts are not modelled, so a member that the receiver type
 * does not declare itself is proven only by being the single candidate of its receiver.
 */
import type { EdgeFact, Resolution } from "../facts.js";
import { MAX_AMBIGUITY_CANDIDATES } from "../limits.js";
import { boundedName } from "../names.js";
import type { CallSite, OutlineFile } from "../types.js";
import {
  ADAPTATION_REASON,
  EXTENSION_REASON,
  IMPLICIT_MEMBER_REASON,
  INCOMPLETE_REASON,
  LOCAL_REASON,
  MAGIC_REASON,
  OPEN_CHAIN_REASON,
  PROPERTY_REASON,
  SEVERAL_REASON,
  edgeFact,
  externalRef,
} from "./edge-fact.js";
import { doubtOf, type Doubt, type Hierarchy, type MemberLookup } from "./hierarchy.js";
import { compareEntries } from "./lookup-order.js";
import { Shadows } from "./shadows.js";
import { NO_SELECTION, entryKey, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Why a target that the search found is not proven: a `Doubt` of the lookup, or something that may bind the call first and is not a graph node. */
type Bound = Doubt | "extension" | "implicit" | "local" | "property";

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
const ANONYMOUS_THIS = "this or super inside an anonymous class body or an object expression is the anonymous object, which is not a declared type";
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

/**
 * What a call without a receiver can bind first: the type that encloses the call, the companion
 * object of an enclosing type (Kotlin), and the companion objects of the superclasses of an enclosing
 * type, which come after the companion of the class itself.
 */
interface Receiver {
  readonly type: SymbolEntry;
  readonly kind: "type" | "companion" | "superclass-companion";
}

/** Resolves the call sites of every outline. */
export class CallResolver {
  /** Memo of the member and function selections, by question; it is cleared when it is full. */
  private readonly selections = new Map<string, Selection>();

  private readonly shadows: Shadows;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {
    this.shadows = new Shadows(index, hierarchy);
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
    const resolution: Resolution = distinct ? "heuristic" : target.base;
    const ambiguityReason = distinct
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

  /** Members of `owner` named `name` that a call with `arity` arguments can reach; asked once per distinct question. */
  private membersWithArity(owner: string, name: string, arity: number): Selection {
    return this.remember(JSON.stringify(["m", owner, name, arity]), () =>
      selectFirst(this.index.membersOf(owner, name).filter((entry) => this.index.accepts(entry.symbol, arity))),
    );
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
    if (site.form === "construct") return this.resolveConstruct(caller, site);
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
    const owner = this.index.enclosingTypes(caller)[0];
    if (owner === undefined) return unresolved(site, "the call is not inside a type");
    const lookup = this.hierarchy.lookupMembers(owner, site.name, site.arity, includeSelf, caller);
    if (lookup.found.count === 0) return this.magicTarget(caller, site, owner, includeSelf) ?? unresolved(site, NOT_FOUND);
    const detail = includeSelf ? "member of the enclosing type or of its supertypes" : "member of a supertype";
    return this.boundByDoubt(doubtOf(lookup), this.boundByScope(site, { kind: "inset", found: lookup.found, base: "verified", detail }), candidateNames(lookup.found, [lookup.visible]));
  }

  /**
   * PHP: a call that no accessible method of the type matches is received by the `__call` of the type
   * (an instance call written `->`) or by its `__call` or `__callStatic` (a call written `::`), found in
   * the type, its parents and its traits (PHP manual, Overloading, Method overloading). The target is that
   * magic method and the result is `heuristic`: what it does with the name is not known.
   */
  private magicTarget(caller: SymbolEntry, site: CallSite, start: SymbolEntry, includeSelf: boolean): Target | undefined {
    if (this.index.settings.language !== "php") return undefined;
    const names = site.text.includes("->") ? ["__call"] : ["__call", "__callStatic"];
    for (const name of names) {
      const found = this.hierarchy.lookupMembers(start, name, site.arity, includeSelf, caller).found;
      if (found.count > 0) return { kind: "inset", found, base: "heuristic", detail: "magic method of the type that receives calls no accessible method matches", ambiguityReason: MAGIC_REASON };
    }
    return undefined;
  }

  /** A target found where something else may bind the name is not proven (only `heuristic`): a lambda or an anonymous body. */
  private boundByScope(site: CallSite, target: Extract<Target, { kind: "inset" }>): Target {
    if (site.memberScope === undefined) return target;
    return { ...target, base: "heuristic", ambiguityReason: site.memberScope === "anonymous" ? ANONYMOUS_REASON : LAMBDA_REASON };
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
    const reason = {
      several: SEVERAL_REASON,
      open: OPEN_CHAIN_REASON,
      adapted: ADAPTATION_REASON,
      extension: EXTENSION_REASON,
      implicit: IMPLICIT_MEMBER_REASON,
      local: LOCAL_REASON,
      property: PROPERTY_REASON,
    }[doubt];
    return { ...target, base: "heuristic", ambiguityReason: reason, ...((doubt === "several" || doubt === "extension") && candidates !== undefined ? { candidates } : {}) };
  }

  private resolveOnType(caller: SymbolEntry, site: CallSite, typeName: string, base: Resolution, detail: string): Target {
    const type = this.index.resolveTypeName(caller, typeName);
    if (type.kind === "external") {
      return type.established
        ? { kind: "external", name: `${type.name}.${site.name}`, resolution: "heuristic", detail: "the type is imported from outside the request" }
        : unresolved(site, "the type is neither declared in the request nor imported");
    }
    const lookup = this.hierarchy.lookupMembers(type.entry, site.name, site.arity, true, caller);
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
    const chained = this.boundByDoubt(doubtOf(lookup), target, candidateNames(lookup.found, [lookup.visible]));
    return type.byWildcard === true ? this.boundByAbsence(chained) : chained;
  }

  private resolveConstruct(caller: SymbolEntry, site: CallSite): Target {
    let type: SymbolEntry | undefined;
    let byWildcard = false;
    if (site.receiver.kind === "self" || site.receiver.kind === "super") {
      const owner = this.index.enclosingTypes(caller)[0];
      if (owner !== undefined) {
        type = site.receiver.kind === "self" ? owner : this.hierarchy.levels(owner, false)[0]?.find((entry) => entry.symbol.kind === "Class");
      }
      if (type === undefined) return unresolved(site, "the constructor owner is not declared in the request");
    } else {
      const resolved = this.index.resolveTypeName(caller, site.name);
      if (resolved.kind === "external") {
        return resolved.established
          ? { kind: "external", name: resolved.name, resolution: "heuristic", detail: "the type is imported from outside the request" }
          : unresolved(site, "the type is neither declared in the request nor imported");
      }
      type = resolved.entry;
      byWildcard = resolved.byWildcard === true;
    }
    const constructors = this.hierarchy.findConstructors(type, site.arity);
    const inherited = this.index.settings.inheritedConstructors === true;
    const capped = (target: Target): Target => (byWildcard ? this.boundByAbsence(target) : target);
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
   * The types whose members a call without a receiver can reach, innermost first: each enclosing type
   * followed by its companion object (Kotlin) and the companion objects of its superclasses in
   * inheritance order (Kotlin specification, Overload resolution, Receivers: priorities). The members of
   * these, and those of their supertypes, are implicit receivers inside the class. In Kotlin the instance
   * of an outer type is a receiver only inside an `inner` class, or when the outer type is an object
   * (Kotlin specification, Declarations, Classifier declaration: nested and inner classifiers); from a
   * nested class, an object or a companion object only the companions of the outer types are reachable
   * (the static scope).
   */
  private implicitReceivers(caller: SymbolEntry): Receiver[] {
    if (this.index.settings.bareCallsReachMembers === false) return [];
    const kotlin = this.index.settings.language === "kotlin";
    const receivers: Receiver[] = [];
    const seen = new Set<string>();
    const add = (type: SymbolEntry | undefined, kind: Receiver["kind"]): void => {
      if (type === undefined || seen.has(entryKey(type))) return;
      seen.add(entryKey(type));
      receivers.push({ type, kind });
    };
    let instance: boolean = true;
    for (const type of this.index.enclosingTypes(caller)) {
      const available: boolean = !kotlin || instance || type.symbol.singleton === true;
      if (available) add(type, "type");
      add(this.index.companionOf(type), "companion");
      for (const superclass of this.hierarchy.superclassesOf(type)) add(this.index.companionOf(superclass), "superclass-companion");
      instance = available && type.symbol.inner === true;
    }
    return receivers;
  }

  /**
   * The member that the first receiver with one reaches. Receivers are tried in order and each one wins
   * over every farther receiver and over every rung below the members, so only the declarations of that
   * receiver compete: a member the receiver type declares itself keeps its level, unless a nearer
   * receiver has an open supertype graph; any other member (an inherited one) is proven only when it is
   * the single candidate of the receiver's supertype graph and that graph is closed. A member of a
   * farther receiver is also capped while something that is not in the lookup may bind first on a nearer
   * receiver (see `Shadows.nearerBinding`).
   */
  private resolveMember(caller: SymbolEntry, site: CallSite, receivers: readonly Receiver[], lookups: readonly MemberLookup[], at: number): Target {
    const receiver = receivers[at] as Receiver;
    const lookup = lookups[at] as MemberLookup;
    const scoped = this.boundByScope(site, {
      kind: "inset",
      found: lookup.found,
      base: "verified",
      detail:
        receiver.kind === "type"
          ? at === 0
            ? "member of the enclosing type or of its supertypes"
            : "member of an outer type"
          : "member of the companion object of an enclosing type or of its supertypes",
    });
    const nearer = receivers.slice(0, at);
    const nearerOpen = nearer.some((one) => this.hierarchy.hasOpenChain(one.type));
    const doubt: Bound | undefined = lookup.own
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
    const receivers = this.implicitReceivers(caller);
    const lookups = receivers.map((receiver) => this.hierarchy.lookupMembers(receiver.type, site.name, site.arity, true, caller));
    const at = lookups.findIndex((lookup) => lookup.found.count > 0);
    const target = at >= 0 ? this.resolveMember(caller, site, receivers, lookups, at) : this.pastReceivers(caller, site, receivers);
    if (site.local === true) return this.boundByDoubt("local", target);
    return this.shadows.propertyBinds(caller, site.name, receivers, at >= 0 ? at : receivers.length - 1) ? this.boundByDoubt("property", target) : target;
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
    const scope = this.index.scopeOf(caller.file.path);
    let externalImport: Target | undefined;
    for (const decl of scope.callables.get(this.index.foldName(site.name)) ?? []) {
      const found = this.functionsNamed(decl.target, site.arity, caller);
      if (found.count > 0) return this.boundByDoubt(open ? "open" : undefined, this.boundByScope(site, { kind: "inset", found, base: "verified", detail: "imported function" }));
      externalImport ??= { kind: "external", name: decl.target, resolution: "heuristic", detail: "the function is imported from outside the request" };
    }
    for (const decl of scope.staticMembers.get(site.name) ?? []) {
      const found = this.membersWithArity(decl.target, decl.member ?? site.name, site.arity);
      if (found.count > 0) return this.boundByDoubt(open ? "open" : undefined, this.boundByScope(site, { kind: "inset", found, base: "verified", detail: "statically imported member" }));
      externalImport ??= { kind: "external", name: `${decl.target}.${decl.member ?? site.name}`, resolution: "heuristic", detail: "the member is statically imported from outside the request" };
    }
    if (externalImport !== undefined) return externalImport;
    // From here on a target is the nearest one only if no file that was not analyzed declares the name nearer.
    const sameNamespace = this.functionsNamed(this.index.join(this.index.namespaceOf(caller), site.name), site.arity, caller);
    if (sameNamespace.count > 0) {
      return this.boundByDoubt(open ? "open" : undefined, this.boundByScope(site, { kind: "inset", found: sameNamespace, base: "verified", detail: "function of the same namespace" }));
    }
    for (const decl of scope.wildcards) {
      const found = this.functionsNamed(this.index.join(decl.target, site.name), site.arity, caller);
      if (found.count > 0) return this.bound(open, site, { kind: "inset", found, base: "verified", detail: "function of a wildcard import" });
    }
    for (const decl of scope.staticWildcards) {
      const found = this.membersWithArity(decl.target, site.name, site.arity);
      if (found.count > 0) return this.bound(open, site, { kind: "inset", found, base: "verified", detail: "member of a static wildcard import" });
    }
    if (this.index.settings.globalFunctionFallback) {
      const global = this.functionsNamed(site.name, site.arity, caller);
      if (global.count > 0) return this.bound(open, site, { kind: "inset", found: global, base: "verified", detail: "function of the global namespace" });
    }
    return unresolved(site, NOT_FOUND);
  }

  /** A target that rests on the absence of a nearer declaration: capped in a lambda or an anonymous body, below an open supertype chain, and in an incomplete request. */
  private bound(open: boolean, site: CallSite, target: Extract<Target, { kind: "inset" }>): Target {
    return this.boundByAbsence(this.boundByDoubt(open ? "open" : undefined, this.boundByScope(site, target)));
  }
}
