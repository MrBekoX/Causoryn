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
import { boundedName, isCutName } from "../names.js";
import type { CallSite, ImportDecl, OutlineFile } from "../types.js";
import {
  DAMAGED_REASON,
  INCOMPLETE_REASON,
  MAGIC_REASON,
  INVOKE_CALL_REASON,
  UNREADABLE_REASON,
  edgeFact,
  externalRef,
} from "./edge-fact.js";
import { IMPLICIT_MEMBERS, NO_MEMBERS, doubtOf, type Hierarchy, type MemberLookup } from "./hierarchy.js";
import { ScopeCaps, boundByDoubt, boundByScope, type Bound, type Inset, type Target } from "./call-caps.js";
import { otherUnseenStar, unseenFunctionImport } from "./unseen-imports.js";
import { KOTLIN_STATIC_MEMBERS, ReceiverScope, type Receiver } from "./receivers.js";
import { recordMayUseImplicit, sameSignature, universalMember } from "./overloads.js";
import { magicMethod } from "./php-magic.js";
import { qualifiedSuperTarget } from "./qualified-super.js";
import { NO_CONSTRUCTOR_REASON, judgeCall, judgeConstruct } from "./runtime-validity.js";
import { Rivals } from "./rivals.js";
import { Shadows } from "./shadows.js";
import { ValueDoubts } from "./value-doubts.js";
import { staticSupply } from "./static-supply.js";
import { NO_SELECTION, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";
import {
  ANONYMOUS_THIS,
  CONSTRUCTOR_ACCESS_REASON,
  IMPLICIT_NODE,
  LONG_NAME_REASON,
  MISMATCH_REASON,
  NOT_FOUND,
  overBudget,
  STATIC_SCOPE_REASON,
  TYPED_REASON,
  candidateNames,
  unresolved,
} from "./call-reasons.js";

/** A CALLS edge together with its caller and, when the target is declared in the request, the target. */
export interface ResolvedCall {
  readonly fact: EdgeFact;
  readonly caller: SymbolEntry;
  readonly targets: readonly SymbolEntry[];
}

/** Bound of the memo of static member lookups; it is cleared when it is full. */
const MAX_STATIC_MEMBER_CACHE = 100_000;

/** Resolves the call sites of every outline. */
export class CallResolver {
  /** Memo of the member and function selections, by question; it is cleared when it is full. */
  private readonly selections = new Map<string, Selection>();

  private readonly shadows: Shadows;

  private readonly receivers: ReceiverScope;

  /** Applicability by type, asked once after a Kotlin call was selected (see `Rivals`). */
  private readonly rivals: Rivals;
  private readonly caps: ScopeCaps;

  /** Kotlin: the values and the invoke operators that may bind a name written like a type (see `ValueDoubts`). */
  private readonly values: ValueDoubts;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {
    this.shadows = new Shadows(index, hierarchy);
    this.receivers = new ReceiverScope(index, hierarchy);
    this.caps = new ScopeCaps(index, hierarchy);
    this.rivals = new Rivals(index, hierarchy, this.shadows, this.receivers, {
      functions: (qualifiedName, arity, from) => this.functionsNamed(qualifiedName, arity, from),
      lookupOn: (receiver, name, arity, from) => this.lookupOn(receiver, name, arity, from),
    });
    this.values = new ValueDoubts(index, hierarchy, this.shadows, this.receivers, this.rivals);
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
          ? { ambiguity: { candidates: [boundedName(target.name)], reason: target.ambiguityReason ?? "the target is named by an import or a declared type outside the request" } }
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
    // An unreadable file proves nothing for its calls, and a call of a name that a file could not read is not proven where it is written (see `markUnreadable`).
    const unread = file.unreadable === true || this.index.isUnread(site.name);
    const damaged = site.damaged === true;
    const resolution: Resolution = distinct || damaged || unread ? "heuristic" : target.base;
    const ambiguityReason = damaged
      ? DAMAGED_REASON
      : unread
        ? UNREADABLE_REASON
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
    // Once the work budget is spent a call is not looked up: its answer is unknown, and so is the answer of the call that spent it, whose walks were cut short.
    if (this.index.budget.spent) return overBudget(site);
    const target = this.resolveLadder(caller, site);
    return this.index.budget.spent ? overBudget(site) : target;
  }

  private resolveLadder(caller: SymbolEntry, site: CallSite): Target {
    const target = this.caps.conditional(this.caps.fieldReceiver(caller, site, this.caps.anonymousSupers(caller, site, this.resolveBound(caller, site))));
    // The last doubt: a call of a class without a constructor taking arguments is proven by the absence of every other callable of the name, which the doubts before this one ask.
    return target.kind === "inset" && target.viaInvoke === true ? boundByDoubt("invoke", target) : target;
  }

  private resolveBound(caller: SymbolEntry, site: CallSite): Target {
    // A name that a reader cut is no longer the name that was written: no declaration is looked up under it, and the call is not reported as absent either.
    if (isCutName(site.name)) return { kind: "external", name: site.text, resolution: "heuristic", detail: LONG_NAME_REASON, ambiguityReason: LONG_NAME_REASON };
    if (site.form === "construct") {
      if (this.index.settings.language === "kotlin" && site.receiver.kind === "none" && !site.name.includes(".")) return this.gate(caller, site, this.resolveBareConstruct(caller, site));
      if (this.index.settings.language === "java" && (site.receiver.kind === "typed" || site.receiver.kind === "unknown")) return this.resolveQualifiedCreation(caller, site);
      const constructed = this.resolveConstruct(caller, site);
      if (constructed.kind !== "inset") return constructed;
      if (this.index.settings.language === "kotlin" && site.receiver.kind === "none" && this.rivals.classifiers.staticFunction(caller, site)) return boundByDoubt("classifier", constructed);
      return site.receiver.kind === "self" || site.receiver.kind === "super" || site.relative === true ? boundByScope(site, constructed) : this.boundByCallerScope(site, constructed);
    }
    return this.gate(caller, site, this.capInternal(caller, site, this.resolveCall(caller, site)));
  }

  /**
   * Kotlin applicability by type (see `Rivals`): a selection that is not the only declaration of the name the call could select is
   * `heuristic`. Another declaration that takes the argument count and has another signature is `several`; what a level cannot
   * settle (an extension, an open supertype graph, an import or a default import the request does not hold) has the reason of
   * its doubt; a request that misses files leaves the absence of a nearer or a farther declaration unproven. A call with an explicit
   * receiver (`this.f(x)`, `Obj.f(x)`, `Type.f(x)`) asks it of the extensions of the receiver (`Rivals.explicit`).
   */
  private gate(caller: SymbolEntry, site: CallSite, target: Target): Target {
    if (this.index.settings.language !== "kotlin" || target.kind !== "inset" || target.base !== "verified") return target;
    const kind = site.receiver.kind;
    if (kind !== "none" && kind !== "self" && kind !== "super" && kind !== "type") return target;
    if (this.shapeMismatch(site, target.found.first)) return boundByDoubt("callShape", target);
    // After the members of the receiver the next candidate is a local extension function (spec, Overload resolution, Call with an explicit receiver).
    if (kind !== "none" && site.localExtension === true) return boundByDoubt("localExtension", target);
    if (kind === "type" && this.values.mayBeValue(caller, site, site.receiver.typeName)) return boundByDoubt("valueReceiver", target);
    const verdict = kind === "none" ? this.rivals.verdict(caller, site.name, site.arity, site.at, target.found.first, { ...(site.named === undefined ? {} : { named: site.named }), ...(site.typeArguments === undefined ? {} : { typeArguments: site.typeArguments }) }) : this.rivals.explicit(caller, site, target.found.first);
    if (verdict.rivals.count > 0) return boundByDoubt(verdict.visibility ?? "several", target, candidateNames(target.found, [verdict.rivals]));
    if (verdict.doubt !== undefined) return boundByDoubt(verdict.doubt, target);
    // A classifier of the called name has a callable of that name: in any scope, whatever the case of the name (a class, an object, a type alias), or nested under `Type` for `Type.name(args)`.
    if (this.rivals.classifiers.rival(caller, site)) return boundByDoubt("classifier", target);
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
    return doubt !== undefined && this.shadows.hasAlternative(caller, site.name, site.arity, target.found.first) ? boundByDoubt(doubt, target) : target;
  }

  private resolveCall(caller: SymbolEntry, site: CallSite): Target {
    switch (site.receiver.kind) {
      case "none":
        return this.resolveUnqualified(caller, site);
      case "self":
      case "super":
        if (site.memberScope === "anonymous") return unresolved(site, ANONYMOUS_THIS);
        return this.resolveOwn(caller, site, site.receiver.kind === "self");
      case "qualifiedSuper":
        return qualifiedSuperTarget(this.index, this.hierarchy, caller, site, site.receiver.typeName);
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
    const inset: Inset = { kind: "inset", found: lookup.found, base: "verified", detail, ...this.ownPath(owner) };
    const target = boundByDoubt(doubtOf(lookup), this.caps.ownScope(caller, site, inset), candidateNames(lookup.found, [lookup.visible]));
    return this.refused(caller, site, lookup.found, undefined, target);
  }

  /** PHP: the call starts at the class of the code, so every conditional type on its way to the declaration caps it (see `ScopeCaps.conditional`). */
  private ownPath(owner: SymbolEntry): { readonly named?: SymbolEntry; readonly own?: true } {
    return this.index.settings.language === "php" ? { named: owner, own: true } : {};
  }

  /**
   * PHP: a call that no accessible method of the type matches is received by a magic method, found in the
   * type, its parents and its traits (PHP manual, Overloading, Method overloading). The target is that magic
   * method and the result is `heuristic`: what it does with the name is not known.
   */
  private magicTarget(caller: SymbolEntry, site: CallSite, start: SymbolEntry, includeSelf: boolean): Target | undefined {
    if (this.index.settings.language !== "php") return undefined;
    const found = magicMethod(this.index, this.hierarchy, caller, site, start, includeSelf);
    return found === undefined ? undefined : { kind: "inset", found, base: "heuristic", detail: "magic method of the type that receives calls no accessible method matches", ambiguityReason: MAGIC_REASON, named: start };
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
    return scoped && target.found.first.some((entry) => entry.symbol.access !== undefined) ? boundByScope(site, target) : target;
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
   * What a call written on the name of a type reaches: only what the type gives to its own name. Java: its static methods (JLS 15.12.3; a class does not
   * inherit the static methods of its interfaces, 8.4.8). Kotlin: a classifier that is not an object gives its name the members of its companion object and
   * its implicit statics (the values of an enum), never an instance member; an object or a companion object is the receiver itself (specification, Overload
   * resolution: Call with an explicit type receiver; Declarations: Companion objects). PHP: the class itself (the rules of `judgeCall` decide a non-static method).
   */
  private typeReceiver(site: CallSite, type: SymbolEntry): { readonly owner: SymbolEntry; readonly staticOnly: boolean } | string {
    const language = this.index.settings.language;
    if (site.receiver.kind !== "type" || (language !== "java" && language !== "kotlin")) return { owner: type, staticOnly: false };
    if (language === "java") return { owner: type, staticOnly: true };
    if (type.symbol.singleton === true) return { owner: type, staticOnly: false };
    if (this.index.hasImplicitMember(type, site.name, site.arity, true)) return IMPLICIT_NODE;
    const companion = this.index.companionOf(type);
    return companion === undefined ? STATIC_SCOPE_REASON : { owner: companion, staticOnly: false };
  }

  private resolveOnType(caller: SymbolEntry, site: CallSite, typeName: string, base: Resolution, detail: string): Target {
    const type = this.index.resolveTypeName(caller, typeName, site.at);
    if (type.kind === "external") {
      return type.established
        ? { kind: "external", name: `${type.name}.${site.name}`, resolution: "heuristic", detail: "the type is imported from outside the request" }
        : unresolved(site, "the type is neither declared in the request nor imported");
    }
    const scope = this.typeReceiver(site, type.entry);
    if (typeof scope === "string") return unresolved(site, scope);
    const receiver = scope.owner;
    const lookup = this.hierarchy.lookupMembers(receiver, site.name, site.arity, true, caller, scope.staticOnly);
    if (lookup.implicit === true && lookup.found.count === 0) return unresolved(site, IMPLICIT_NODE);
    // `E.valueOf(x)` names the static scope of the enum E together with its companion (spec, Declarations, Enum class declaration).
    const enumStatic = site.receiver.kind === "type" && this.sharesEnumStatics(receiver, site);
    if (lookup.found.count === 0) {
      return enumStatic ? unresolved(site, IMPLICIT_NODE) : (this.magicTarget(caller, site, receiver, true) ?? unresolved(site, NOT_FOUND));
    }
    const target: Target = {
      kind: "inset",
      found: lookup.found,
      base,
      detail,
      named: receiver,
      ...(base === "heuristic" ? { ambiguityReason: TYPED_REASON } : {}),
    };
    const chained = this.boundByCallerScope(site, boundByDoubt(enumStatic ? "implicitDeclaration" : doubtOf(lookup), target, candidateNames(lookup.found, [lookup.visible])));
    const named = type.byWildcard === true ? this.boundByAbsence(chained) : chained;
    return this.refused(caller, site, lookup.found, receiver, type.open === true ? boundByDoubt("typeName", named) : named);
  }

  /**
   * Kotlin: true when every declaration selected is one that the call cannot bind: a named argument that none of its parameters has, or a number of
   * explicit type arguments other than the type parameters it declares (spec, Overload resolution: the candidates are filtered by the named
   * parameters and by the specified type arguments). The declaration that the call binds is then another one, which is not a graph node or not selected.
   */
  private shapeMismatch(site: CallSite, selected: readonly SymbolEntry[]): boolean {
    if (site.named === undefined && site.typeArguments === undefined) return false;
    return selected.every((entry) => {
      const decl = entry.symbol;
      const names = decl.parameterNames;
      if (site.named !== undefined && (names === undefined || site.named.some((name) => !names.includes(name)))) return true;
      return site.typeArguments !== undefined && (decl.typeParameters ?? decl.typeVariables?.length ?? 0) !== site.typeArguments;
    });
  }

  /** Kotlin: true when `type` is the companion of an enum class that has an implicit static member of the call's name, which `Enum.name(...)` reaches next to the members of the companion. */
  private sharesEnumStatics(type: SymbolEntry, site: CallSite): boolean {
    if (this.index.settings.language !== "kotlin" || type.symbol.companion !== true || type.symbol.parent === undefined || !KOTLIN_STATIC_MEMBERS.has(site.name)) return false;
    const owner = this.index.entryOf(type.file.path, type.symbol.parent);
    return owner !== undefined && this.index.hasImplicitMember(owner, site.name, site.arity, true);
  }

  /** A call that PHP refuses at run time binds no declaration (see `judgeCall`): `unresolved`, or only `heuristic` where a supertype outside the request may settle it. */
  private refused(caller: SymbolEntry, site: CallSite, found: Selection, named: SymbolEntry | undefined, target: Target): Target {
    const verdict = judgeCall(this.index, this.hierarchy, caller, site, found.first, named);
    if (verdict === undefined) return target;
    if (verdict.kind === "rejected") return unresolved(site, verdict.reason);
    if (verdict.kind === "retarget" && target.kind === "inset") return boundByDoubt("several", { ...target, found: selectFirst(verdict.entries) }, candidateNames(selectFirst(verdict.entries), [found]));
    return boundByDoubt(verdict.kind === "thisObject" ? "thisObject" : "open", target);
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
      return site.local === true ? boundByDoubt("local", bound) : bound;
    }
    if (site.local !== true && receivers.some((receiver) => this.lookupOn(receiver, asCall.name, asCall.arity, caller).found.count > 0)) return this.resolveUnqualified(caller, asCall);
    if (constructed.kind !== "inset") return constructed;
    let target = boundByScope(site, constructed);
    if (site.local === true) return boundByDoubt("local", target);
    // The constructor is a candidate of step 3 only because no receiver has a member of the name: that proof is missing when a supertype is outside the request, or the request misses files that may declare a member or an extension on a receiver.
    if (receivers.some((receiver) => this.hierarchy.hasOpenChain(receiver.type))) target = boundByDoubt("open", target);
    if (receivers.length > 0) target = this.boundByAbsence(target);
    const rival = this.topLevelRival(caller, asCall);
    if (rival !== undefined) target = boundByDoubt(rival === "unseen" ? "unseen" : "several", target, candidateNames(constructed.found, [rival === "unseen" ? NO_SELECTION : rival]));
    const binding = receivers.length === 0 ? undefined : this.shadows.nearerBinding(caller, site.name, site.arity, receivers.map((receiver) => receiver.type));
    target = boundByDoubt(binding?.kind, target, candidateNames(constructed.found, [binding?.candidates ?? NO_SELECTION]));
    if (opaque) target = boundByDoubt("receiver", target);
    return this.shadows.propertyBinds(caller, site.name, receivers, receivers.length - 1) ? boundByDoubt("property", target) : target;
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
    // An import that could not be read may be an explicit import of a function of the name.
    if (scope.unreadable) return "unseen";
    const sameNamespace = this.functionsNamed(this.index.join(this.index.namespaceOf(caller), site.name), site.arity, caller);
    return sameNamespace.count > 0 ? sameNamespace : undefined;
  }

  /**
   * Java `primary.new Inner()`: `Inner` is a member type of the compile-time type of the primary (JLS 15.9.1), declared or inherited, so it is read as the member
   * of the declared type of the qualifier; with no declared type the call binds nothing. The declared type is not the runtime type, so a target is only `heuristic`.
   */
  private resolveQualifiedCreation(caller: SymbolEntry, site: CallSite): Target {
    if (site.receiver.kind !== "typed") return unresolved(site, "the qualifier of the creation has no declared type, and the class it creates is a member type of that type");
    const constructed = this.resolveConstruct(caller, { ...site, name: `${site.receiver.typeName}.${site.name}`, receiver: { kind: "none" } });
    return constructed.kind === "inset" ? { ...constructed, base: "heuristic", ambiguityReason: TYPED_REASON } : constructed;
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
    // A Kotlin object has no constructor: `Name(args)` calls its `invoke` operator (spec, Overload resolution, Callables and invoke convention).
    if (this.index.settings.language === "kotlin" && site.receiver.kind === "none" && type.symbol.singleton === true) {
      const invoke = this.hierarchy.lookupMembers(type, "invoke", site.arity, true, caller);
      if (invoke.found.count === 0) return unresolved(site, INVOKE_CALL_REASON);
      return { kind: "inset", found: invoke.found, base: "heuristic", detail: "invoke operator of the object", ambiguityReason: INVOKE_CALL_REASON };
    }
    // The class a `new Name` names is part of what the call depends on (see `ScopeCaps.conditional`); `self` and `parent` name the class the code runs in.
    const own = site.receiver.kind === "self" || site.receiver.kind === "super";
    const origin = own ? this.index.enclosingTypes(caller)[0] : undefined;
    const named = own ? (origin === undefined ? {} : this.ownPath(origin)) : { named: type };
    // Where the class scope of the call is not the one of the declaration that holds it, the caller says nothing about access: the scope cap decides.
    const unscoped = site.memberScope === "anonymous" || site.memberScope === "closure" || site.memberScope === "trait";
    const constructors = this.hierarchy.findConstructors(type, site.arity, unscoped ? undefined : caller);
    if (constructors.unreachable === true) return unresolved(site, CONSTRUCTOR_ACCESS_REASON);
    const inherited = this.index.settings.inheritedConstructors === true;
    const capped = (target: Target): Target => {
      const absent = byWildcard ? this.boundByAbsence(target) : target;
      return maybeHidden ? boundByDoubt("typeName", absent) : absent;
    };
    if (constructors.matching.count > 0) {
      const found = constructors.matching;
      const target: Target = { kind: "inset", found, base: "verified", detail: "constructor of the named type", ...named };
      // A record that declares no canonical or compact constructor has the implicit one (JLS 8.10.4), which a call of its arity may reach instead of the declared ones.
      const implicit = recordMayUseImplicit(this.index.settings.language, type, site.arity, found);
      // Kotlin: the companion object of the class may take the arguments through `invoke` where the constructor does not.
      const invoke = this.index.settings.language === "kotlin" && site.receiver.kind !== "self" && site.receiver.kind !== "super" && site.arity > 0 && this.values.companionMayInvoke(caller, type, site.arity);
      return capped(boundByDoubt(implicit ? "implicitDeclaration" : invoke ? "invoke" : inherited || constructors.reach.open ? doubtOf(constructors.reach) : undefined, target, candidateNames(found, [constructors.reach.visible])));
    }
    const typeOnly = selectFirst([type]);
    // `parent::__construct()` is a call of the constructor of the class, and PHP throws when it has none (`ZEND_INIT_STATIC_METHOD_CALL`: `Cannot call constructor`).
    if (inherited && site.receiver.kind === "super" && !constructors.declared && site.memberScope === undefined && !this.hierarchy.hasOpenChain(type)) return unresolved(site, NO_CONSTRUCTOR_REASON);
    if (constructors.declared) {
      return { kind: "inset", found: typeOnly, base: "heuristic", detail: "the named type declares constructors, none matches the argument count", ambiguityReason: MISMATCH_REASON, ...named };
    }
    // A Kotlin class with no constructor has the implicit one without parameters: a call with arguments is no call of it (it may be a companion `invoke` or a function).
    if (this.index.settings.language === "kotlin" && site.receiver.kind !== "self" && site.receiver.kind !== "super" && site.arity > 0 && type.symbol.kind === "Class") {
      return { kind: "inset", found: typeOnly, base: "verified", detail: "the named type declares no constructor that takes arguments", viaInvoke: true, ...named };
    }
    return capped(
      boundByDoubt(inherited && this.hierarchy.hasOpenChain(type) ? "open" : undefined, {
        kind: "inset",
        found: typeOnly,
        base: "verified",
        detail: inherited
          ? "the named type and its supertypes in the request declare no constructor"
          : "the named type declares no constructor, so the call reaches its implicit constructor",
        ...named,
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
    const scoped = boundByScope(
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
    const proven = boundByDoubt(binding?.kind, boundByDoubt(doubt, scoped, candidates), candidates);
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
    if (site.local === true) return boundByDoubt("local", target);
    if (opaque) target = boundByDoubt("receiver", target);
    return this.shadows.propertyBinds(caller, site.name, receivers, at >= 0 ? at : receivers.length - 1) ? boundByDoubt("property", target) : target;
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
    const shadowed = binding === undefined || target.kind !== "inset" ? target : boundByDoubt(binding.kind, target, candidateNames(target.found, [binding.candidates]));
    return this.boundByAbsence(shadowed);
  }

  /** The rungs below the members: explicit and static imports, the namespace of the caller, wildcard imports and the global namespace. Reached only when no receiver has an accessible member of the name. */
  private resolveByRung(caller: SymbolEntry, site: CallSite, receivers: readonly Receiver[]): Target {
    // A method that every type has without declaring it (Java `Object`, Kotlin `Any`) is a member of the type around the call, and a member binds before every rung below: the
    // import of a function of that name is not the callee (JLS 6.4.1, 15.12.1; Kotlin specification, Overload resolution). The members are not nodes, so the call is not proven.
    const language = this.index.settings.language ?? "";
    if (receivers.some((receiver) => receiver.kind !== "static" && universalMember(language, receiver.type.symbol.kind, site.name, site.arity))) return unresolved(site, IMPLICIT_NODE);
    // Every rung below is reached only because no enclosing type has the member; that proof is missing when a supertype is unknown.
    const open = receivers.some((receiver) => this.hierarchy.hasOpenChain(receiver.type));
    const scope = this.index.scopeOf(caller.file.path, caller.symbol.block, site.at);
    let externalImport: Target | undefined;
    const explicit = scope.callables.get(this.index.foldName(site.name)) ?? [];
    // The imports of one name are asked one by one: the scan pays one step for each (a spent budget skips it, and the call is then reported over budget).
    for (const decl of this.index.budget.charge(explicit.length) ? explicit : []) {
      const found = this.functionsNamed(decl.target, site.arity, caller);
      if (found.count > 0) {
        const unseen = explicit.some((other) => other !== decl && unseenFunctionImport(this.index, other));
        return boundByDoubt(open ? "open" : unseen ? "unseen" : undefined, boundByScope(site, { kind: "inset", found, base: "verified", detail: "imported function" }));
      }
      externalImport ??= { kind: "external", name: decl.target, resolution: "heuristic", detail: "the function is imported from outside the request" };
    }
    const singles = scope.staticMembers.get(site.name) ?? [];
    const imported = singles.length === 0 ? undefined : staticSupply(this.index, this.hierarchy, caller, site, singles);
    if (imported !== undefined && imported.found.count > 0 && !imported.implicit) {
      const target: Target = { kind: "inset", found: imported.found, base: "verified", detail: "statically imported member" };
      const competing = this.onDemandRivals(caller, site, imported.found, scope.staticWildcards);
      return boundByDoubt(imported.doubt ?? competing.doubt ?? (open ? "open" : undefined), boundByScope(site, target), candidateNames(imported.found, [competing.found]));
    }
    const single = singles[0];
    if (single !== undefined) {
      externalImport ??= { kind: "external", name: `${single.target}.${single.member ?? site.name}`, resolution: "heuristic", detail: "the member is statically imported from outside the request" };
    }
    if (externalImport !== undefined) return externalImport;
    // From here on a target is the nearest one only if no file that was not analyzed declares the name nearer.
    const sameNamespace = this.functionsNamed(this.index.join(this.index.namespaceOf(caller), site.name), site.arity, caller);
    if (sameNamespace.count > 0) {
      return boundByDoubt(open ? "open" : scope.unreadable ? "unseen" : undefined, boundByScope(site, { kind: "inset", found: sameNamespace, base: "verified", detail: "function of the same namespace" }));
    }
    // Each import on demand is asked for the name: the scan pays one step for each (a spent budget skips it, and the call is then reported over budget).
    for (const decl of this.index.budget.charge(scope.wildcards.length) ? scope.wildcards : []) {
      const found = this.functionsNamed(this.index.join(decl.target, site.name), site.arity, caller);
      if (found.count > 0) {
        // A function that a file of the package of the caller that was not read completely may hide binds before an import on demand.
        const unseen = scope.unreadable || otherUnseenStar(this.index, scope.wildcards, decl) || this.index.openNamespaces.has(this.index.namespaceOf(caller));
        return this.bound(open, site, { kind: "inset", found, base: "verified", detail: "function of a wildcard import" }, unseen);
      }
    }
    const onDemand = scope.staticWildcards.length === 0 ? undefined : staticSupply(this.index, this.hierarchy, caller, site, scope.staticWildcards);
    if (onDemand?.implicit === true) return unresolved(site, IMPLICIT_NODE);
    if (onDemand !== undefined && onDemand.found.count > 0) {
      const target: Target = { kind: "inset", found: onDemand.found, base: "verified", detail: "member of a static wildcard import" };
      return this.boundByAbsence(boundByDoubt(onDemand.doubt ?? (open ? "open" : undefined), boundByScope(site, target), candidateNames(onDemand.found, [])));
    }
    if (this.index.settings.globalFunctionFallback) {
      const global = this.functionsNamed(site.name, site.arity, caller);
      // The global function is the answer only when no name of the file binds the name nearer: an import that was not read may be that name.
      // A function of the namespace of the caller that an unreadable file hides is found before the global one (PHP manual, Namespaces, Fallback to global function).
      if (global.count > 0) return this.bound(open, site, { kind: "inset", found: global, base: "verified", detail: "function of the global namespace" }, scope.unreadable || this.index.openNamespaces.has(this.index.namespaceOf(caller)));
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
    const supply = staticSupply(this.index, this.hierarchy, caller, site, wildcards);
    const rivals = [...supply.found.first, ...supply.visible].filter((entry) => !imported.first.some((own) => sameSignature(this.index, own, entry)));
    if (rivals.length > 0) return { found: selectFirst(rivals), doubt: "several" };
    return { found: NO_SELECTION, doubt: supply.doubts.find((doubt) => doubt !== "several") };
  }

  /** A target that rests on the absence of a nearer declaration: capped in a lambda or an anonymous body, below an open supertype chain, and in an incomplete request. */
  private bound(open: boolean, site: CallSite, target: Inset, unseen = false): Target {
    return this.boundByAbsence(boundByDoubt(open ? "open" : unseen ? "unseen" : undefined, boundByScope(site, target)));
  }
}
