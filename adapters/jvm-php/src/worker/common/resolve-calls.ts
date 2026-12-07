/**
 * The call ladder, the same for every language: which declaration a call expression reaches. A
 * target is `verified` when the request proves it (a member of the enclosing type, a statically
 * named type, an import of a declared symbol, a member inherited from the only declaration of its
 * name in a closed supertype graph), `heuristic` when it rests on a declared type or an import of
 * something outside the request, or when several declarations of the name are visible, and
 * `unresolved` (an `UnknownExternal` node named by the callee text, never an invented symbol)
 * otherwise. No type inference and no overload resolution beyond argument count is claimed, and
 * neither access modifiers, nor overriding, nor trait conflict resolution are modelled: a member
 * that the receiver type does not declare itself is proven only by being the single candidate.
 */
import type { EdgeFact, Resolution } from "../facts.js";
import { MAX_AMBIGUITY_CANDIDATES } from "../limits.js";
import { boundedName } from "../names.js";
import type { CallSite, OutlineFile } from "../types.js";
import { ADAPTATION_REASON, INCOMPLETE_REASON, OPEN_CHAIN_REASON, SEVERAL_REASON, edgeFact, externalRef } from "./edge-fact.js";
import { doubtOf, type Doubt, type Hierarchy, type MemberLookup } from "./hierarchy.js";
import { compareEntries } from "./lookup-order.js";
import { entryKey, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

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

/** True when the selections hold more than one distinct declaration between them. */
function holdMoreThanOne(selections: readonly Selection[]): boolean {
  let first: string | undefined;
  for (const selection of selections) {
    if (selection.count > 1) return true;
    const entry = selection.first[0];
    if (entry === undefined) continue;
    const key = entryKey(entry);
    if (first === undefined) first = key;
    else if (first !== key) return true;
  }
  return false;
}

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

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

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
  private functionsNamed(qualifiedName: string, arity: number): Selection {
    return this.remember(JSON.stringify(["f", qualifiedName, arity]), () =>
      selectFirst(this.index.lookupFunctions(qualifiedName).filter((entry) => this.index.accepts(entry.symbol, arity))),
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
    const lookup = this.hierarchy.lookupMembers(owner, site.name, site.arity, includeSelf);
    if (lookup.found.count === 0) return unresolved(site, NOT_FOUND);
    const detail = includeSelf ? "member of the enclosing type or of its supertypes" : "member of a supertype";
    return this.boundByDoubt(doubtOf(lookup), this.boundByScope(site, { kind: "inset", found: lookup.found, base: "verified", detail }), candidateNames(lookup.found, [lookup.visible]));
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
   * A target that a doubt (see `doubtOf`) keeps from being proven is only `heuristic`, with the fixed
   * reason of that doubt: several declarations of the name are visible (`candidates` names them), a
   * supertype outside the request, or in an incomplete request one bound through a wildcard import,
   * may declare the name, or a trait adaptation applies. The request being complete does not matter.
   */
  private boundByDoubt(doubt: Doubt | undefined, target: Target, candidates?: readonly string[]): Target {
    if (doubt === undefined || target.kind !== "inset" || target.base !== "verified") return target;
    switch (doubt) {
      case "several":
        return { ...target, base: "heuristic", ambiguityReason: SEVERAL_REASON, ...(candidates === undefined ? {} : { candidates }) };
      case "open":
        return { ...target, base: "heuristic", ambiguityReason: OPEN_CHAIN_REASON };
      case "adapted":
        return { ...target, base: "heuristic", ambiguityReason: ADAPTATION_REASON };
    }
  }

  private resolveOnType(caller: SymbolEntry, site: CallSite, typeName: string, base: Resolution, detail: string): Target {
    const type = this.index.resolveTypeName(caller, typeName);
    if (type.kind === "external") {
      return type.established
        ? { kind: "external", name: `${type.name}.${site.name}`, resolution: "heuristic", detail: "the type is imported from outside the request" }
        : unresolved(site, "the type is neither declared in the request nor imported");
    }
    const lookup = this.hierarchy.lookupMembers(type.entry, site.name, site.arity, true);
    if (lookup.found.count === 0) {
      return unresolved(site, NOT_FOUND);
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
   * inheritance order. The members of these, and those of their supertypes, are implicit receivers
   * inside the class.
   */
  private implicitReceivers(caller: SymbolEntry): Receiver[] {
    if (this.index.settings.bareCallsReachMembers === false) return [];
    const receivers: Receiver[] = [];
    const seen = new Set<string>();
    const add = (type: SymbolEntry | undefined, kind: Receiver["kind"]): void => {
      if (type === undefined || seen.has(entryKey(type))) return;
      seen.add(entryKey(type));
      receivers.push({ type, kind });
    };
    for (const type of this.index.enclosingTypes(caller)) {
      add(type, "type");
      add(this.index.companionOf(type), "companion");
      for (const superclass of this.hierarchy.superclassesOf(type)) add(this.index.companionOf(superclass), "superclass-companion");
    }
    return receivers;
  }

  /**
   * The declarations the rungs below the members can bind a call without a receiver to: explicit and
   * static imports, the namespace of the caller, wildcard imports and the global namespace. Only the
   * ones the request declares count; the rungs themselves are tried in `resolveUnqualified`.
   */
  private nonMemberSelections(caller: SymbolEntry, site: CallSite): Selection[] {
    const scope = this.index.scopeOf(caller.file.path);
    const found: Selection[] = [];
    for (const decl of scope.explicit.get(this.index.foldName(site.name)) ?? []) found.push(this.functionsNamed(decl.target, site.arity));
    for (const decl of scope.staticMembers.get(site.name) ?? []) found.push(this.membersWithArity(decl.target, decl.member ?? site.name, site.arity));
    found.push(this.functionsNamed(this.index.join(this.index.namespaceOf(caller), site.name), site.arity));
    for (const decl of scope.wildcards) found.push(this.functionsNamed(this.index.join(decl.target, site.name), site.arity));
    for (const decl of scope.staticWildcards) found.push(this.membersWithArity(decl.target, site.name, site.arity));
    if (this.index.settings.globalFunctionFallback) found.push(this.functionsNamed(site.name, site.arity));
    return found;
  }

  /**
   * The member that the first receiver with one reaches. A member the receiver type declares itself
   * keeps its level, unless a nearer receiver has an open supertype graph. Any other member (an
   * inherited one, or a member of the companion of a superclass) is proven only when it is the single
   * declaration of the name in the whole search: every receiver with its supertype graph, and the
   * rungs below the members; and only when every graph of the search is closed.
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
    const open = (list: readonly Receiver[]): boolean => list.some((one) => this.hierarchy.hasOpenChain(one.type));
    if (lookup.own && receiver.kind !== "superclass-companion") return this.boundByDoubt(open(receivers.slice(0, at)) ? "open" : undefined, scoped);
    const visible = [...lookups.map((one) => one.visible), ...this.nonMemberSelections(caller, site)];
    const doubt: Doubt | undefined = holdMoreThanOne(visible) ? "several" : open(receivers) ? "open" : lookups.some((one) => one.adapted) ? "adapted" : undefined;
    return this.boundByDoubt(doubt, scoped, candidateNames(lookup.found, visible));
  }

  private resolveUnqualified(caller: SymbolEntry, site: CallSite): Target {
    const receivers = this.implicitReceivers(caller);
    const lookups = receivers.map((receiver) => this.hierarchy.lookupMembers(receiver.type, site.name, site.arity, true));
    const at = lookups.findIndex((lookup) => lookup.found.count > 0);
    if (at >= 0) return this.resolveMember(caller, site, receivers, lookups, at);
    // Every rung below is reached only because no enclosing type has the member; that proof is missing when a supertype is unknown.
    const open = receivers.some((receiver) => this.hierarchy.hasOpenChain(receiver.type));
    const scope = this.index.scopeOf(caller.file.path);
    let externalImport: Target | undefined;
    for (const decl of scope.explicit.get(this.index.foldName(site.name)) ?? []) {
      const found = this.functionsNamed(decl.target, site.arity);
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
    const sameNamespace = this.functionsNamed(this.index.join(this.index.namespaceOf(caller), site.name), site.arity);
    if (sameNamespace.count > 0) {
      return this.boundByDoubt(open ? "open" : undefined, this.boundByScope(site, { kind: "inset", found: sameNamespace, base: "verified", detail: "function of the same namespace" }));
    }
    for (const decl of scope.wildcards) {
      const found = this.functionsNamed(this.index.join(decl.target, site.name), site.arity);
      if (found.count > 0) return this.bound(open, site, { kind: "inset", found, base: "verified", detail: "function of a wildcard import" });
    }
    for (const decl of scope.staticWildcards) {
      const found = this.membersWithArity(decl.target, site.name, site.arity);
      if (found.count > 0) return this.bound(open, site, { kind: "inset", found, base: "verified", detail: "member of a static wildcard import" });
    }
    if (this.index.settings.globalFunctionFallback) {
      const global = this.functionsNamed(site.name, site.arity);
      if (global.count > 0) return this.bound(open, site, { kind: "inset", found: global, base: "verified", detail: "function of the global namespace" });
    }
    return unresolved(site, NOT_FOUND);
  }

  /** A target that rests on the absence of a nearer declaration: capped in a lambda or an anonymous body, below an open supertype chain, and in an incomplete request. */
  private bound(open: boolean, site: CallSite, target: Extract<Target, { kind: "inset" }>): Target {
    return this.boundByAbsence(this.boundByDoubt(open ? "open" : undefined, this.boundByScope(site, target)));
  }
}
