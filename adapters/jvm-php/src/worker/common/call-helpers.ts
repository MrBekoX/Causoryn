/**
 * Stateless helpers shared by `CallResolver`: emitting edge facts, type-receiver scoping,
 * Kotlin call-shape and enum-static checks, and companion `invoke` fallback.
 */
import type { EdgeFact, Resolution } from "../facts.js";
import { boundedName } from "../names.js";
import type { CallSite, OutlineFile } from "../types.js";
import type { Target } from "./call-caps.js";
import { IMPLICIT_NODE, STATIC_SCOPE_REASON } from "./call-reasons.js";
import { DAMAGED_REASON, INVOKE_CALL_REASON, UNREADABLE_REASON, edgeFact, externalRef } from "./edge-fact.js";
import type { Hierarchy } from "./hierarchy.js";
import { KOTLIN_STATIC_MEMBERS } from "./receivers.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

/** A CALLS edge together with its caller and, when the target is declared in the request, the target. */
export interface ResolvedCall {
  readonly fact: EdgeFact;
  readonly caller: SymbolEntry;
  readonly targets: readonly SymbolEntry[];
}

/** Turns a resolved call `target` into graph edge fact(s). */
export function emitCallFacts(index: SymbolIndex, file: OutlineFile, caller: SymbolEntry, site: CallSite, target: Target): ResolvedCall[] {
  const from = index.refOf(caller);
  const position = { file, startLine: site.line, endLine: site.endLine };
  if (target.kind === "external") {
    const fact = edgeFact("CALLS", from, externalRef(target.name), target.resolution, position, target.detail, {
      ...(target.resolution === "heuristic"
        ? { ambiguity: { candidates: [boundedName(target.name)], reason: target.ambiguityReason ?? "the target is named by an import or a declared type outside the request" } }
        : {}),
    });
    return [{ fact, caller, targets: [] }];
  }
  const ordered = target.found.first;
  const distinct = target.found.count > 1;
  const candidates = target.candidates ?? ordered.map((entry) => entry.symbol.qualifiedName);
  const unread = file.unreadable === true || index.isUnread(site.name);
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
    fact: edgeFact("CALLS", from, index.refOf(entry), resolution, position, target.detail, {
      ...(ambiguityReason === undefined ? {} : { ambiguity: { candidates, reason: ambiguityReason } }),
    }),
  }));
}

/** What a call written on the name of a type reaches (Java static methods, Kotlin companion/object/enum statics, PHP class). */
export function typeReceiverScope(index: SymbolIndex, site: CallSite, type: SymbolEntry): { readonly owner: SymbolEntry; readonly staticOnly: boolean } | string {
  const language = index.settings.language;
  if (site.receiver.kind !== "type" || (language !== "java" && language !== "kotlin")) return { owner: type, staticOnly: false };
  if (language === "java") return { owner: type, staticOnly: true };
  if (type.symbol.singleton === true) return { owner: type, staticOnly: false };
  if (index.hasImplicitMember(type, site.name, site.arity, true)) return IMPLICIT_NODE;
  const companion = index.companionOf(type);
  return companion === undefined ? STATIC_SCOPE_REASON : { owner: companion, staticOnly: false };
}

/** Kotlin: true when every declaration selected cannot bind the call's named arguments or explicit type arguments. */
export function callShapeMismatch(site: CallSite, selected: readonly SymbolEntry[]): boolean {
  if (site.named === undefined && site.typeArguments === undefined) return false;
  return selected.every((entry) => {
    const decl = entry.symbol;
    const names = decl.parameterNames;
    if (site.named !== undefined && (names === undefined || site.named.some((name) => !names.includes(name)))) return true;
    return site.typeArguments !== undefined && (decl.typeParameters ?? decl.typeVariables?.length ?? 0) !== site.typeArguments;
  });
}

/** Kotlin: true when `type` is the companion of an enum class that has an implicit static member of the call's name. */
export function sharesKotlinEnumStatics(index: SymbolIndex, type: SymbolEntry, site: CallSite): boolean {
  if (index.settings.language !== "kotlin" || type.symbol.companion !== true || type.symbol.parent === undefined || !KOTLIN_STATIC_MEMBERS.has(site.name)) return false;
  const owner = index.entryOf(type.file.path, type.symbol.parent);
  return owner !== undefined && index.hasImplicitMember(owner, site.name, site.arity, true);
}

/** Kotlin: resolves `Type(args)` to an accessible `operator fun invoke` of `type`'s companion object when no constructor matches or is accessible. */
export function kotlinCompanionInvoke(index: SymbolIndex, hierarchy: Hierarchy, caller: SymbolEntry, site: CallSite, type: SymbolEntry): Target | undefined {
  if (index.settings.language !== "kotlin" || site.receiver.kind !== "none") return undefined;
  const companion = index.companionOf(type);
  if (companion === undefined) return undefined;
  const invoke = hierarchy.lookupMembers(companion, "invoke", site.arity, true, caller);
  if (invoke.found.count === 0) return undefined;
  return { kind: "inset", found: invoke.found, base: "heuristic", detail: "invoke operator of the companion object", ambiguityReason: INVOKE_CALL_REASON };
}
